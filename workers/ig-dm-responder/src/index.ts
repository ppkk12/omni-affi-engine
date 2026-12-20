import { parseWebhook } from './instagram.ts';
import type { Responder } from './responder.ts';

export { Responder } from './responder.ts';

export interface Env {
  RESPONDER: DurableObjectNamespace<Responder>;
  /** キー "keywords" に keywords.json の中身を入れる */
  KEYWORDS?: KVNamespace;
  /** KV を使わない場合の代わり */
  KEYWORDS_JSON?: string;
  IG_USER_ID: string;
  IG_ACCESS_TOKEN: string;
  /** カンマ区切りで複数指定できる（Meta アプリと Instagram アプリのシークレット） */
  IG_APP_SECRET: string;
  WEBHOOK_VERIFY_TOKEN: string;
  DISCORD_WEBHOOK_URL?: string;
  POLL_COMMENTS?: string;
  HOURLY_LIMIT?: string;
  REPEAT_DAYS?: string;
  /** テスト用 */
  IG_API_BASE?: string;
}

const MAX_BODY = 512 * 1024;

async function signed(secrets: string, header: string | null, body: ArrayBuffer): Promise<boolean> {
  const hex = /^sha256=([0-9a-f]{64})$/i.exec(header ?? '')?.[1];
  if (!hex) return false;
  const mac = Uint8Array.from(hex.match(/../g)!, (h) => parseInt(h, 16));
  for (const secret of secrets.split(',').map((s) => s.trim()).filter(Boolean)) {
    const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
    if (await crypto.subtle.verify('HMAC', key, mac, body)) return true;
  }
  return false;
}

const text = (body: string, status = 200) => new Response(body, { status, headers: { 'content-type': 'text/plain; charset=utf-8' } });

export default {
  async fetch(req, env): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname !== '/webhook') return text('not found', 404);
    const responder = env.RESPONDER.getByName(env.IG_USER_ID);

    if (req.method === 'GET') {
      const q = url.searchParams;
      const ok = q.get('hub.mode') === 'subscribe' && !!env.WEBHOOK_VERIFY_TOKEN && q.get('hub.verify_token') === env.WEBHOOK_VERIFY_TOKEN;
      return ok ? text(q.get('hub.challenge') ?? '') : text('forbidden', 403);
    }
    if (req.method !== 'POST') return text('method not allowed', 405);
    if (Number(req.headers.get('content-length')) > MAX_BODY) return text('too large', 413);
    const body = await req.arrayBuffer();
    if (body.byteLength > MAX_BODY) return text('too large', 413);
    if (!(await signed(env.IG_APP_SECRET ?? '', req.headers.get('x-hub-signature-256'), body))) return text('invalid signature', 401);
    let payload: unknown;
    try {
      payload = JSON.parse(new TextDecoder().decode(body));
    } catch {
      return text('invalid json', 400);
    }
    // 記録に失敗したら500を返し、Meta の再送に任せる
    await responder.enqueue(parseWebhook(payload, env.IG_USER_ID));
    return text('ok');
  },

  async scheduled(_event, env): Promise<void> {
    await env.RESPONDER.getByName(env.IG_USER_ID).tick();
  },
} satisfies ExportedHandler<Env>;
