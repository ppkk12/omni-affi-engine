/**
 * .env の値を GitHub の Secrets / Variables に登録する。値は標準入力で渡し、表示しない。
 * 登録するのは下の一覧だけ（PC固有のパスなど、ほかの環境変数は送らない）。
 * 使い方: npm run github:secrets <所有者/リポジトリ>
 */
import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseEnv } from 'node:util';
import { ROOT } from '../config.ts';

export const SECRETS = ['GEMINI_API_KEY', 'DISCORD_WEBHOOK_URL', 'IG_USER_ID', 'IG_ACCESS_TOKEN', 'YT_CLIENT_ID', 'YT_CLIENT_SECRET', 'YT_REFRESH_TOKEN', 'GH_SECRETS_PAT', 'RAKUTEN_APPLICATION_ID', 'RAKUTEN_ACCESS_KEY', 'OFFERS_JSON'];
export const VARIABLES = ['MODE', 'CHANNELS', 'BRAND_NAME', 'GEMINI_MODEL', 'GEMINI_FALLBACK_MODEL', 'YT_PRIVACY', 'COMMENT_DM', 'TTS_PROVIDERS', 'RAKUTEN_REFERER'];

export function toRegister(env: Record<string, string | undefined>): { kind: 'secret' | 'variable'; name: string; value: string }[] {
  const pick = (kind: 'secret' | 'variable', names: string[]) => names.flatMap((name) => (env[name]?.trim() ? [{ kind, name, value: env[name]!.trim() }] : []));
  return [...pick('secret', SECRETS), ...pick('variable', VARIABLES)];
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const repo = process.argv[2];
  if (!repo) throw new Error('登録先を指定してください: npm run github:secrets <所有者/リポジトリ>');
  for (const { kind, name, value } of toRegister(parseEnv(await readFile(path.join(ROOT, '.env'), 'utf8')))) {
    const r = spawnSync('gh', [kind, 'set', name, '-R', repo], { input: value, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`${name} を登録できませんでした: ${r.error?.message ?? r.stderr}`);
    console.log(`登録しました: ${name}`);
  }
}
