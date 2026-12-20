export type Outcome =
  | { kind: 'ok' }
  /** 送りすぎ・規約上の一時ブロック。指定秒数は全体を止める */
  | { kind: 'pause'; seconds: number; reason: string }
  /** トークンか権限の問題。人が直すまで全体を止める */
  | { kind: 'stop'; reason: string }
  | { kind: 'retry'; reason: string }
  /** この相手にだけ送れない */
  | { kind: 'fail'; reason: string };

const HOUR = 3600;

/** Graph API はレート超過や権限切れも HTTP 400 で返すため、本文のコードで判定する */
export function classify(status: number, body: string, retryAfter?: string | null): Outcome {
  if (status >= 200 && status < 300) return { kind: 'ok' };
  let e: { code?: number; error_subcode?: number; message?: string; is_transient?: boolean } = {};
  try {
    e = (JSON.parse(body) as { error?: typeof e }).error ?? {};
  } catch {
    /* 本文がJSONでなければHTTPステータスで判定 */
  }
  const code = e.code ?? 0;
  const reason = `HTTP ${status} (#${code}) ${e.message ?? ''}`.trim().slice(0, 200);
  // 同じコメントに返信済み。前回の送信が成功していて、応答だけ受け取れなかった場合に起きる
  if (code === 10900) return { kind: 'ok' };
  if (code === 190 || code === 102 || status === 401) return { kind: 'stop', reason };
  if (code === 368) return { kind: 'pause', seconds: 24 * HOUR, reason };
  if (status === 429 || [4, 17, 32, 613].includes(code) || (code >= 80000 && code <= 80014)) {
    return { kind: 'pause', seconds: Number(retryAfter) || HOUR, reason };
  }
  // 2534022: 返信できる期間を過ぎた。権限不足と同じ #10 で返るが、相手ごとの問題
  if (e.error_subcode === 2534022) return { kind: 'fail', reason };
  if (code === 3 || code === 10 || (code >= 200 && code <= 299)) return { kind: 'stop', reason };
  if (e.is_transient || code === 1 || code === 2 || status >= 500) return { kind: 'retry', reason };
  return { kind: 'fail', reason };
}

export interface Comment {
  id: string;
  /** 取得できないときは空文字 */
  userId: string;
  text: string;
  /** コメント時刻(ミリ秒) */
  at: number;
}

type Change = { field?: string; value?: { id?: string; text?: string; from?: { id?: string } } };
type Entry = Change & { id?: string; time?: number; changes?: Change[] };

/** Webhook の本文から、他人が書いたコメントだけを取り出す */
export function parseWebhook(payload: unknown, ownId: string): Comment[] {
  const roots = (Array.isArray(payload) ? payload : [payload]) as { object?: string; entry?: Entry[] }[];
  return roots
    .filter((r) => r?.object === 'instagram')
    .flatMap((r) => r.entry ?? [])
    .flatMap((e) => {
      if (e.id !== ownId) {
        console.warn('IG_USER_ID と違うアカウントの通知なので無視します');
        return [];
      }
      // time は秒で届くが、ミリ秒の場合にも対応しておく
      const time = e.time ?? 0;
      const at = time > 1e12 ? time : time > 0 ? time * 1000 : Date.now();
      return (e.changes ?? [e]).flatMap(({ field, value: v }) =>
        field === 'comments' && v?.id && v.text && v.from?.id !== ownId ? [{ id: v.id, userId: v.from?.id ?? '', text: v.text, at }] : [],
      );
    });
}

export class Graph {
  private readonly base: string;
  private readonly token: string;
  constructor(token: string, base = 'https://graph.instagram.com') {
    this.token = token;
    this.base = base;
  }

  private call(path: string, init: RequestInit = {}): Promise<Response> {
    return fetch(`${this.base}/${path}`, {
      ...init,
      headers: { authorization: `Bearer ${this.token}`, 'content-type': 'application/json' },
      signal: AbortSignal.timeout(15_000),
    });
  }

  /** 1コメントにつき1通だけ送れる。Meta側でも二重送信が拒否されるため、失敗時に再試行してよい */
  async privateReply(igId: string, commentId: string, text: string): Promise<Outcome> {
    try {
      const res = await this.call(`v27.0/${igId}/messages`, {
        method: 'POST',
        body: JSON.stringify({ recipient: { comment_id: commentId }, message: { text } }),
      });
      return classify(res.status, await res.text(), res.headers.get('retry-after'));
    } catch (e) {
      return { kind: 'retry', reason: String(e).slice(0, 200) };
    }
  }

  private async get<T>(path: string): Promise<{ outcome: Outcome; data?: T }> {
    try {
      const res = await this.call(path);
      const body = await res.text();
      const outcome = classify(res.status, body, res.headers.get('retry-after'));
      return outcome.kind === 'ok' ? { outcome, data: JSON.parse(body) as T } : { outcome };
    } catch (e) {
      return { outcome: { kind: 'retry', reason: String(e).slice(0, 200) } };
    }
  }

  /** 最近の投稿についた新しいコメントを集める。無料プランの外部通信は1回の実行で50件まで */
  async recentComments(igId: string, since: number): Promise<{ outcome: Outcome; comments: Comment[] }> {
    const media = await this.get<{ data: { id: string; comments_count?: number }[] }>(`v27.0/${igId}/media?fields=id,comments_count&limit=20`);
    const comments: Comment[] = [];
    for (const m of media.data?.data ?? []) {
      if (!m.comments_count) continue;
      const r = await this.get<{ data: { id: string; text?: string; timestamp: string; from?: { id?: string } }[] }>(
        `v27.0/${m.id}/comments?fields=id,text,timestamp,from&limit=50`,
      );
      if (r.outcome.kind === 'pause' || r.outcome.kind === 'stop') return { outcome: r.outcome, comments };
      for (const c of r.data?.data ?? []) {
        const at = Date.parse(c.timestamp.replace(/([+-]\d{2})(\d{2})$/, '$1:$2'));
        if (c.text && at >= since && c.from?.id !== igId) comments.push({ id: c.id, userId: c.from?.id ?? '', text: c.text, at });
      }
    }
    return { outcome: media.outcome, comments };
  }

  async refreshToken(): Promise<string | null> {
    const r = await this.get<{ access_token?: string }>('refresh_access_token?grant_type=ig_refresh_token');
    if (r.outcome.kind !== 'ok') console.warn(`トークンを延長できません: ${'reason' in r.outcome ? r.outcome.reason : ''}`);
    return r.data?.access_token ?? null;
  }
}
