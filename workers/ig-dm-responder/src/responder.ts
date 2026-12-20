import { DurableObject } from 'cloudflare:workers';
import type { Env } from './index.ts';
import { Graph, type Comment, type Outcome } from './instagram.ts';
import { match, parseRules, type Rule } from './rules.ts';

const MINUTE = 60_000;
const DAY = 86_400_000;
/** 返信できるのはコメントから7日以内。境界で失敗しないよう少し手前で打ち切る */
const REPLY_WINDOW = 6.5 * DAY;
const BATCH = 10;
const MAX_ATTEMPTS = 5;
const MAX_CONSECUTIVE_FAILS = 5;

type Job = { comment_id: string; offer_id: string; commented_at: number; attempts: number };

/**
 * 送信待ち・送信済み・停止状態を1か所で管理する。
 * KV は書き込みの反映が遅れるため、同時に届いた通知の重複を防げない。Durable Object なら順番に処理される。
 */
export class Responder extends DurableObject<Env> {
  private readonly sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS jobs (
      comment_id TEXT PRIMARY KEY, user_id TEXT NOT NULL, offer_id TEXT NOT NULL, status TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0, commented_at INTEGER NOT NULL, next_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`);
    this.sql.exec('CREATE INDEX IF NOT EXISTS by_status ON jobs(status, next_at)');
    this.sql.exec('CREATE INDEX IF NOT EXISTS by_user ON jobs(user_id, offer_id)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)');
  }

  private get(k: string): string | undefined {
    return this.sql.exec<{ v: string }>('SELECT v FROM meta WHERE k = ?', k).toArray()[0]?.v;
  }
  private set(k: string, v: string | number): void {
    this.sql.exec('INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)', k, String(v));
  }

  private async rules(): Promise<Rule[]> {
    const raw = (await this.env.KEYWORDS?.get('keywords')) ?? this.env.KEYWORDS_JSON;
    if (!raw) throw new Error('キーワードが未設定です（KV の keywords か KEYWORDS_JSON）');
    return parseRules(raw);
  }

  /** 登録されたトークンを使い、以後は自動延長した値を使う。Secret が差し替えられたら停止も解除する */
  private async token(): Promise<string> {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(this.env.IG_ACCESS_TOKEN));
    const seed = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
    if (this.get('seed') !== seed) {
      this.set('seed', seed);
      this.set('token', this.env.IG_ACCESS_TOKEN);
      this.set('refreshed_at', Date.now());
      this.sql.exec("DELETE FROM meta WHERE k IN ('stopped', 'pause_until', 'fails')");
    }
    return this.get('token')!;
  }

  private async graph(): Promise<Graph> {
    return new Graph(await this.token(), this.env.IG_API_BASE || undefined);
  }

  /** 対象のコメントだけを送信待ちに積む。送信はアラームで行い、Webhook にはすぐ応答する */
  async enqueue(comments: Comment[]): Promise<number> {
    if (comments.length === 0) return 0;
    const rules = await this.rules();
    const now = Date.now();
    const repeatAfter = now - (Number(this.env.REPEAT_DAYS) || 30) * DAY;
    let added = 0;
    for (const c of comments) {
      const rule = match(rules, c.text);
      if (!rule || now - c.at > REPLY_WINDOW) continue;
      if (this.sql.exec('SELECT 1 FROM jobs WHERE comment_id = ?', c.id).toArray().length > 0) continue;
      const user = c.userId || `comment:${c.id}`;
      const seen = this.sql.exec(
        "SELECT 1 FROM jobs WHERE user_id = ? AND offer_id = ? AND status IN ('queued', 'sent') AND updated_at > ? LIMIT 1",
        user, rule.offerId, repeatAfter,
      ).toArray().length > 0;
      this.sql.exec(
        'INSERT INTO jobs (comment_id, user_id, offer_id, status, commented_at, next_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        c.id, user, rule.offerId, seen ? 'duplicate' : 'queued', c.at, now, now,
      );
      if (!seen) added++;
    }
    if (added > 0) await this.schedule();
    return added;
  }

  /** 1時間あたりの上限に達しているとき、次に送れる時刻を返す */
  private quotaFreeAt(now: number): number {
    const limit = Number(this.env.HOURLY_LIMIT) || 200;
    const sent = this.sql.exec<{ updated_at: number }>(
      "SELECT updated_at FROM jobs WHERE status = 'sent' AND updated_at > ? ORDER BY updated_at DESC LIMIT 1 OFFSET ?",
      now - 60 * MINUTE, limit - 1,
    ).toArray()[0];
    return sent ? sent.updated_at + 60 * MINUTE : 0;
  }

  private async schedule(): Promise<void> {
    await this.token(); // Secret の差し替えを先に反映する
    if (this.get('stopped')) return;
    const next = this.sql.exec<{ t: number | null }>("SELECT MIN(next_at) AS t FROM jobs WHERE status = 'queued'").one().t;
    if (next === null) return;
    const now = Date.now();
    await this.ctx.storage.setAlarm(Math.max(now, next, Number(this.get('pause_until') ?? 0), this.quotaFreeAt(now)));
  }

  override async alarm(): Promise<void> {
    const graph = await this.graph();
    const rules = await this.rules();
    for (let i = 0; i < BATCH; i++) {
      const now = Date.now();
      if (this.get('stopped') || now < Number(this.get('pause_until') ?? 0) || now < this.quotaFreeAt(now)) break;
      const job = this.sql.exec<Job>(
        "SELECT comment_id, offer_id, commented_at, attempts FROM jobs WHERE status = 'queued' AND next_at <= ? ORDER BY commented_at LIMIT 1", now,
      ).toArray()[0];
      if (!job) break;
      const rule = rules.find((r) => r.offerId === job.offer_id);
      if (!rule || now - job.commented_at > REPLY_WINDOW) {
        this.finish(job, 'expired');
        continue;
      }
      await this.settle(job, await graph.privateReply(this.env.IG_USER_ID, job.comment_id, rule.text));
    }
    await this.schedule();
  }

  private finish(job: Job, status: 'sent' | 'failed' | 'expired'): void {
    this.sql.exec('UPDATE jobs SET status = ?, attempts = attempts + 1, updated_at = ? WHERE comment_id = ?', status, Date.now(), job.comment_id);
  }

  private async settle(job: Job, o: Outcome): Promise<void> {
    if (o.kind === 'ok') {
      this.finish(job, 'sent');
      this.set('fails', 0);
      return;
    }
    console.warn(`送信できません (${o.kind}): ${o.reason}`);
    // 全体の停止では、このコメントを送信待ちのまま残す
    if (o.kind === 'pause' || o.kind === 'stop') return this.halt(o);
    if (o.kind === 'retry' && job.attempts + 1 < MAX_ATTEMPTS) {
      this.sql.exec('UPDATE jobs SET attempts = attempts + 1, next_at = ? WHERE comment_id = ?', Date.now() + 2 ** job.attempts * MINUTE, job.comment_id);
      return;
    }
    this.finish(job, 'failed');
    const fails = Number(this.get('fails') ?? 0) + 1;
    this.set('fails', fails);
    // 続けて失敗するのは、相手ではなくこちら側の問題。送り続けるとアカウントの評価を下げる
    if (fails >= MAX_CONSECUTIVE_FAILS) {
      this.set('fails', 0);
      await this.halt({ kind: 'pause', seconds: 3600, reason: `${fails}件続けて失敗: ${o.reason}` });
    }
  }

  private async halt(o: Extract<Outcome, { kind: 'pause' | 'stop' }>): Promise<void> {
    if (o.kind === 'stop') this.set('stopped', o.reason);
    else this.set('pause_until', Date.now() + o.seconds * 1000);
    if (!this.env.DISCORD_WEBHOOK_URL) return;
    const how = o.kind === 'stop' ? 'IG_ACCESS_TOKEN を更新すると再開します。' : `${Math.ceil(o.seconds / 60)}分後に自動で再開します。`;
    await fetch(this.env.DISCORD_WEBHOOK_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content: `⏸️ コメントへのDM返信を止めました。${how}\n${o.reason}`, allowed_mentions: { parse: [] } }),
      signal: AbortSignal.timeout(10_000),
    }).catch((e: unknown) => console.warn(`Discordに通知できません: ${String(e)}`));
  }

  /** 定期実行: トークン延長、古い記録の削除、（設定時のみ）コメントの確認 */
  async tick(): Promise<void> {
    const graph = await this.graph();
    const now = Date.now();
    const keep = Math.max(Number(this.env.REPEAT_DAYS) || 30, 8) * DAY;
    this.sql.exec("DELETE FROM jobs WHERE status != 'queued' AND updated_at < ?", now - keep);
    if (this.get('stopped')) return;
    if (now - Number(this.get('refreshed_at')) > 7 * DAY) {
      const token = await graph.refreshToken();
      if (token) {
        this.set('token', token);
        this.set('refreshed_at', now);
      }
    }
    if (this.env.POLL_COMMENTS === 'true' && now >= Number(this.get('pause_until') ?? 0)) {
      const r = await graph.recentComments(this.env.IG_USER_ID, now - REPLY_WINDOW);
      await this.enqueue(r.comments);
      if (r.outcome.kind === 'pause' || r.outcome.kind === 'stop') await this.halt(r.outcome);
    }
    await this.schedule();
  }
}
