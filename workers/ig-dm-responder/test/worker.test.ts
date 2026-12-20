import { createHmac } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { classify, parseWebhook } from '../src/instagram.ts';
import { match, parseRules } from '../src/rules.ts';

const RULES = JSON.stringify([
  { offerId: 'minutes', keyword: '議事録', text: '【PR】https://example.com/a' },
  { offerId: 'ai', keyword: 'AI議事録', text: '【PR】https://example.com/b' },
]);

describe('キーワード', () => {
  const rules = parseRules(RULES);
  it('全角・空白・大文字小文字の違いを吸収し、長いほうを優先する', () => {
    expect(match(rules, '議 事録ください！')?.offerId).toBe('minutes');
    expect(match(rules, 'ａｉ議事録')?.offerId).toBe('ai');
    expect(match(rules, 'すごい')).toBeUndefined();
  });
  it('1000バイトを超える本文と空のキーワードを拒否する', () => {
    expect(() => parseRules(JSON.stringify([{ offerId: 'x', keyword: 'a', text: 'あ'.repeat(334) }]))).toThrow(/1000バイト/);
    expect(() => parseRules(JSON.stringify([{ offerId: 'x', keyword: ' ', text: 'a' }]))).toThrow(/空の項目/);
  });
});

describe('エラーの分類', () => {
  const err = (code: number, extra = {}) => JSON.stringify({ error: { code, message: 'm', ...extra } });
  it.each([
    [400, err(613), 'pause'], [429, '', 'pause'], [400, err(368), 'pause'], [400, err(190), 'stop'], [403, err(200), 'stop'],
    [400, err(10), 'stop'], [400, err(10, { error_subcode: 2534022 }), 'fail'], [400, err(100), 'fail'],
    [400, err(10900), 'ok'], [500, 'oops', 'retry'], [200, '{}', 'ok'],
  ])('HTTP %i %s は %s', (status, body, kind) => expect(classify(status, body).kind).toBe(kind));
  it('停止時間は Retry-After を優先し、なければ1時間。規約ブロックは24時間', () => {
    expect(classify(429, '', '30')).toMatchObject({ seconds: 30 });
    expect(classify(400, err(4))).toMatchObject({ seconds: 3600 });
    expect(classify(400, err(368))).toMatchObject({ seconds: 86400 });
  });
});

it('通知の本文は、配列でも changes なしでも読め、自分と他アカウントのコメントは除く', () => {
  const v = (id: string, from = 'u') => ({ field: 'comments', value: { id, text: 't', from: { id: from } } });
  const root = { object: 'instagram', entry: [{ id: 'me', time: 1_790_000_000, changes: [v('1'), v('2', 'me'), { ...v('3'), field: 'likes' }] }, { id: 'me', ...v('4') }, { id: 'other', changes: [v('5')] }] };
  expect(parseWebhook([root], 'me').map((c) => c.id)).toEqual(['1', '4']);
  expect(parseWebhook(root, 'me')[0]!.at).toBe(1_790_000_000_000);
  expect(parseWebhook({ object: 'page', entry: root.entry }, 'me')).toEqual([]);
});

/** 実際の Workers ランタイムで動かす。Instagram と Discord は手元のサーバーで模倣する */
describe('Worker', () => {
  let script: string;
  let mf: Miniflare;
  let api: Server;
  let persist: string;
  let sent: { comment: string; text: string; token: string; path: string }[];
  let notices: string[];
  let reply: (comment: string, token: string) => [number, unknown, Record<string, string>?];
  let polled: unknown[];

  beforeAll(async () => {
    const r = await build({ entryPoints: [path.join(import.meta.dirname, '../src/index.ts')], bundle: true, format: 'esm', write: false, external: ['cloudflare:workers'], target: 'es2024' });
    script = r.outputFiles[0]!.text;
  });
  const start = (over: Record<string, string> = {}) =>
    new Miniflare({ ...convertV4MiniflareOptions({
      modules: true, script, compatibilityDate: '2026-12-01',
      durableObjects: { RESPONDER: { className: 'Responder', useSQLite: true } },
      bindings: {
        IG_USER_ID: 'me', IG_ACCESS_TOKEN: 'tok1', IG_APP_SECRET: 'other, secret', WEBHOOK_VERIFY_TOKEN: 'verify', KEYWORDS_JSON: RULES,
        IG_API_BASE: `http://127.0.0.1:${(api.address() as AddressInfo).port}`, DISCORD_WEBHOOK_URL: `http://127.0.0.1:${(api.address() as AddressInfo).port}/discord`, ...over,
      },
    } as Parameters<typeof convertV4MiniflareOptions>[0]), resourcePersistencePath: persist });

  beforeEach(async () => {
    sent = [];
    notices = [];
    polled = [];
    reply = () => [200, { message_id: 'm' }];
    persist = mkdtempSync(path.join(tmpdir(), 'ig-dm-'));
    api = createServer(async (req, res) => {
      let raw = '';
      for await (const c of req) raw += c;
      const json = raw ? JSON.parse(raw) : {};
      const end = (status: number, body: unknown, headers = {}) => void res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(body));
      if (req.url === '/discord') return notices.push(json.content), end(200, {});
      if (req.url!.includes('/me/media')) return end(200, { data: [{ id: 'post', comments_count: polled.length }, { id: 'quiet', comments_count: 0 }] });
      if (req.url!.includes('/comments')) return end(200, { data: polled });
      const token = req.headers.authorization!.replace('Bearer ', '');
      sent.push({ comment: json.recipient.comment_id, text: json.message.text, token, path: req.url! });
      const [status, body, headers] = reply(json.recipient.comment_id, token);
      end(status, body, headers);
    });
    await new Promise<void>((r) => api.listen(0, '127.0.0.1', r));
    mf = start();
  });
  afterEach(async () => {
    await mf?.dispose();
    api.closeAllConnections();
    api.close();
  });

  const sign = (body: string, secret = 'secret') => `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
  const comment = (id: string, user: string, text = '議事録') => ({ field: 'comments', value: { id, text, from: { id: user, username: user } } });
  const notify = async (changes: unknown[], o: { secret?: string; ageDays?: number } = {}) => {
    const body = JSON.stringify({ object: 'instagram', entry: [{ id: 'me', time: Math.floor(Date.now() / 1000 - (o.ageDays ?? 0) * 86400), changes }] });
    return (await mf.dispatchFetch('http://w/webhook', { method: 'POST', body, headers: { 'x-hub-signature-256': sign(body, o.secret) } })).status;
  };
  const until = async (cond: () => boolean, ms = 5000) => {
    const end = Date.now() + ms;
    while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 25));
    expect(cond()).toBe(true);
  };
  const quiet = () => new Promise((r) => setTimeout(r, 500));
  const tick = async () => void (await (await mf.getWorker()).scheduled());

  it('接続確認に応答し、合言葉が違えば拒否する', async () => {
    const get = (t: string) => mf.dispatchFetch(`http://w/webhook?hub.mode=subscribe&hub.verify_token=${t}&hub.challenge=123`);
    expect(await (await get('verify')).text()).toBe('123');
    expect((await get('wrong')).status).toBe(403);
    expect((await mf.dispatchFetch('http://w/')).status).toBe(404);
  });
  it('署名のない通知、違う鍵の通知は拒否する', async () => {
    expect(await notify([comment('c1', 'u1')], { secret: 'fake' })).toBe(401);
    expect((await mf.dispatchFetch('http://w/webhook', { method: 'POST', body: '{}' })).status).toBe(401);
    await quiet();
    expect(sent).toEqual([]);
  });
  it('キーワードを含むコメントにだけ、対応する案件のリンクを送る', async () => {
    expect(await notify([comment('c1', 'u1', '議事録ください'), comment('c2', 'u2', 'いいね'), comment('c3', 'u3', 'AI議事録'), comment('c4', 'me')])).toBe(200);
    await until(() => sent.length === 2);
    await quiet();
    expect(sent.map((s) => [s.comment, s.text]).sort()).toEqual([['c1', '【PR】https://example.com/a'], ['c3', '【PR】https://example.com/b']]);
    expect(sent[0]).toMatchObject({ token: 'tok1', path: '/v27.0/me/messages' });
  });
  it('同じ通知の再送、同時の通知、同じ人の2回目のコメントには送らない', async () => {
    await Promise.all([1, 2, 3].map(() => notify([comment('c1', 'u1')])));
    await notify([comment('c2', 'u1')]);
    await until(() => sent.length >= 1);
    await notify([comment('c3', 'u1'), comment('c4', 'u2')]);
    await until(() => sent.length >= 2);
    await quiet();
    expect(sent.map((s) => s.comment)).toEqual(['c1', 'c4']);
  });
  it('7日の期限に近いコメントには送らない', async () => {
    await notify([comment('c1', 'u1')], { ageDays: 6.8 });
    await quiet();
    expect(sent).toEqual([]);
  });
  it('レート制限では全体を止め、時間がたつと残りを送る', async () => {
    let limited = true;
    reply = () => (limited ? [400, { error: { code: 613, message: 'limit' } }, { 'retry-after': '2' }] : [200, {}]);
    await notify([comment('c1', 'u1'), comment('c2', 'u2')]);
    await until(() => notices.length === 1);
    await notify([comment('c3', 'u3')]);
    await quiet();
    expect(sent).toHaveLength(1);
    limited = false;
    await until(() => sent.length === 4);
    expect(new Set(sent.slice(1).map((s) => s.comment))).toEqual(new Set(['c1', 'c2', 'c3']));
  });
  it('1時間の上限に達したら、残りは送信待ちのままにする', async () => {
    await mf?.dispose();
    mf = start({ HOURLY_LIMIT: '2' });
    await notify([1, 2, 3, 4].map((i) => comment(`c${i}`, `u${i}`)));
    await until(() => sent.length === 2);
    await quiet();
    expect(sent).toHaveLength(2);
  });
  it('トークン切れで止まり、Secret を差し替えると送信待ちから再開する', async () => {
    reply = (_, token) => (token === 'tok1' ? [400, { error: { code: 190, message: 'expired' } }] : [200, {}]);
    await notify([comment('c1', 'u1'), comment('c2', 'u2')]);
    await until(() => notices.length === 1);
    await tick();
    await quiet();
    expect(sent).toHaveLength(1);
    await mf?.dispose();
    mf = start({ IG_ACCESS_TOKEN: 'tok2' });
    await tick();
    await until(() => sent.length === 3);
    expect(sent.slice(1).every((s) => s.token === 'tok2')).toBe(true);
  });
  it('送れない相手は飛ばして続け、5件続いたら止まる', async () => {
    reply = () => [400, { error: { code: 100, message: 'cannot message' } }];
    await notify(Array.from({ length: 8 }, (_, i) => comment(`c${i}`, `u${i}`)));
    await until(() => notices.length === 1);
    await quiet();
    expect(sent).toHaveLength(5);
  });
  it('審査前の確認モード: 定期実行でコメントを拾い、Webhook と重なっても1通だけ送る', async () => {
    const at = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString().replace(/\.\d+Z$/, '+0000');
    polled = [{ id: 'p1', text: '議事録', timestamp: at(0), from: { id: 'u1' } }, { id: 'p2', text: '議事録', timestamp: at(8), from: { id: 'u2' } }, { id: 'p3', text: '議事録', timestamp: at(1) }];
    await tick();
    await quiet();
    expect(sent).toEqual([]);
    await mf?.dispose();
    mf = start({ POLL_COMMENTS: 'true' });
    await notify([comment('p1', 'u1')]);
    await tick();
    await tick();
    await until(() => sent.length === 2);
    await quiet();
    expect(sent.map((s) => s.comment).sort()).toEqual(['p1', 'p3']);
  });
});
