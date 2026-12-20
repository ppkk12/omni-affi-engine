/**
 * YouTube のリフレッシュトークンを取得し、.env に保存する。手元のPCで1回だけ実行する。
 * 使い方: .env に YT_CLIENT_ID / YT_CLIENT_SECRET を書いて npm run youtube:auth
 */
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { loadConfig, loadEnvFile } from '../config.ts';
import { requestJson } from '../lib/http.ts';
import { saveEnv } from './env-file.ts';

loadEnvFile();
const cfg = loadConfig();
if (!cfg.YT_CLIENT_ID || !cfg.YT_CLIENT_SECRET) throw new Error('.env に YT_CLIENT_ID と YT_CLIENT_SECRET を設定してください');

const verifier = randomBytes(48).toString('base64url');
const state = randomBytes(16).toString('hex');
const server = createServer();
await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
const redirect = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
url.search = new URLSearchParams({
  client_id: cfg.YT_CLIENT_ID,
  redirect_uri: redirect,
  response_type: 'code',
  scope: 'https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.readonly',
  access_type: 'offline',
  prompt: 'consent',
  state,
  code_challenge: createHash('sha256').update(verifier).digest('base64url'),
  code_challenge_method: 'S256',
}).toString();
console.log(`次のURLをブラウザで開き、投稿先のYouTubeチャンネルで許可してください:\n\n${url}\n`);

const code = await new Promise<string>((resolve, reject) => {
  server.on('request', (req, res) => {
    const q = new URL(req.url ?? '/', redirect).searchParams;
    if (!q.has('code') && !q.has('error')) return void res.writeHead(404).end();
    const ok = q.get('state') === state && q.has('code');
    res.writeHead(ok ? 200 : 400, { 'content-type': 'text/plain; charset=utf-8' }).end(ok ? '完了しました。ターミナルに戻ってください。' : '認証に失敗しました。');
    if (ok) resolve(q.get('code')!);
    else reject(new Error(`認証に失敗しました: ${q.get('error') ?? 'state が一致しません'}`));
  });
});
server.close();
const token = await requestJson<{ refresh_token?: string }>(`${cfg.YT_OAUTH_BASE}/token`, {
  service: 'YouTube',
  method: 'POST',
  body: new URLSearchParams({ client_id: cfg.YT_CLIENT_ID, client_secret: cfg.YT_CLIENT_SECRET, code, code_verifier: verifier, grant_type: 'authorization_code', redirect_uri: redirect }),
});
if (!token.refresh_token) throw new Error('リフレッシュトークンが返されませんでした。Googleアカウントの「サードパーティのアクセス」から一度解除して、やり直してください');
await saveEnv('YT_REFRESH_TOKEN', token.refresh_token);
console.log('YT_REFRESH_TOKEN を .env に保存しました');
