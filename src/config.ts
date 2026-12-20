import { existsSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { ConfigError } from './lib/errors.ts';
import { CHANNELS, SLOTS, type Channel } from './types.ts';

export const ROOT = path.resolve(import.meta.dirname, '..');

const bool = (fallback: boolean) =>
  z
    .enum(['true', 'false'])
    .optional()
    .transform((v) => (v === undefined ? fallback : v === 'true'));
const int = (fallback: number) => z.coerce.number().int().nonnegative().default(fallback);

const EnvSchema = z.object({
  MODE: z.enum(['approval', 'autopilot']).default('approval'),
  /** 投稿枠。指定すると、その枠の投稿先だけに絞る */
  SLOT: z.enum(['morning', 'evening']).optional(),
  CHANNELS: z.string().default(CHANNELS.join(',')),
  BRAND_NAME: z.string().default(''),

  GEMINI_API_KEY: z.string().optional(),
  GEMINI_MODEL: z.string().default('gemini-3.8-flash'),
  GEMINI_FALLBACK_MODEL: z.string().default('gemini-3.5-flash-lite'),
  GEMINI_BASE_URL: z.url().default('https://generativelanguage.googleapis.com'),

  RAKUTEN_APPLICATION_ID: z.string().optional(),
  RAKUTEN_ACCESS_KEY: z.string().optional(),
  RAKUTEN_REFERER: z.url().optional(),
  RAKUTEN_BASE_URL: z.url().default('https://openapi.rakuten.co.jp'),

  IG_USER_ID: z.string().optional(),
  IG_ACCESS_TOKEN: z.string().optional(),
  /** 省略時はトークンの種類から決まる（posters/instagram.ts の graphBase） */
  IG_API_BASE: z.url().optional(),
  IG_API_VERSION: z.string().default('v27.0'),
  IG_HASHTAG_LIMIT: int(5),
  IG_AI_LABEL: bool(true),

  YT_CLIENT_ID: z.string().optional(),
  YT_CLIENT_SECRET: z.string().optional(),
  YT_REFRESH_TOKEN: z.string().optional(),
  YT_PRIVACY: z.enum(['public', 'unlisted', 'private']).default('public'),
  YT_API_BASE: z.url().default('https://www.googleapis.com'),
  YT_OAUTH_BASE: z.url().default('https://oauth2.googleapis.com'),

  DISCORD_WEBHOOK_URL: z.url().optional(),

  GITHUB_REPOSITORY: z.string().optional(),
  GITHUB_TOKEN: z.string().optional(),
  GH_SECRETS_PAT: z.string().optional(),
  PAGES_REMOTE_URL: z.string().optional(),
  PAGES_BASE_URL: z.url().optional(),
  PAGES_TIMEOUT_SEC: int(900),
  POLL_INTERVAL_SEC: z.coerce.number().positive().default(15),

  /** コメント→DMのWorkerを公開し、動作を確認してから true にする */
  COMMENT_DM: bool(false),
  /** 左から順に試す。edge / edge-alt / openjtalk */
  TTS_PROVIDERS: z.string().default('edge,edge-alt,openjtalk'),
  TTS_TIMEOUT_SEC: int(120),

  OFFERS_JSON: z.string().optional(),
  DATA_DIR: z.string().default(path.join(ROOT, 'data')),
  OUT_DIR: z.string().default(path.join(ROOT, 'out')),
  BGM_DIR: z.string().default(path.join(ROOT, 'assets', 'bgm')),
  PYTHON_BIN: z.string().default(process.platform === 'win32' ? 'python' : 'python3'),
  FFMPEG_BIN: z.string().default('ffmpeg'),
  FFPROBE_BIN: z.string().default('ffprobe'),

  TOPIC_COOLDOWN_DAYS: int(30),
  OFFER_COOLDOWN_DAYS: int(2),
  OFFER_FACT_MAX_AGE_DAYS: int(90),
  MEDIA_RETENTION_DAYS: int(7),
  PASS_SCORE: int(85),
  MAX_REWRITES: int(3),
});

export type Config = Omit<z.infer<typeof EnvSchema>, 'CHANNELS' | 'TTS_PROVIDERS'> & { CHANNELS: Channel[]; TTS_PROVIDERS: string[] };

const TTS_NAMES = ['edge', 'edge-alt', 'openjtalk'];
const list = (s: string) => [...new Set(s.split(',').map((x) => x.trim()).filter(Boolean))];

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  // GitHub Actions は未設定の vars / secrets を空文字で渡してくる
  const cleaned = Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined && v.trim() !== ''));
  const parsed = EnvSchema.safeParse(cleaned);
  if (!parsed.success) throw new ConfigError(`環境変数が不正です:\n${z.prettifyError(parsed.error)}`);
  const names = parsed.data.CHANNELS.split(',').map((s) => s.trim()).filter(Boolean);
  const unknown = names.filter((n) => !(CHANNELS as readonly string[]).includes(n));
  if (unknown.length > 0 || names.length === 0) {
    throw new ConfigError(`CHANNELS が不正です: ${unknown.join(', ') || '(空)'}。使える値: ${CHANNELS.join(', ')}`);
  }
  const tts = list(parsed.data.TTS_PROVIDERS);
  if (tts.length === 0 || tts.some((t) => !TTS_NAMES.includes(t))) throw new ConfigError(`TTS_PROVIDERS が不正です: ${tts.join(', ') || '(空)'}。使える値: ${TTS_NAMES.join(', ')}`);
  return { ...parsed.data, TTS_PROVIDERS: tts, CHANNELS: [...new Set(names)] as Channel[] };
}

/** SLOT の枠に合わせて投稿先を絞る。使う投稿先が残らなければ null */
export function forSlot(cfg: Config): Config | null {
  if (!cfg.SLOT) return cfg;
  const allowed: readonly Channel[] = SLOTS[cfg.SLOT].channels;
  const channels = cfg.CHANNELS.filter((c) => allowed.includes(c));
  return channels.length > 0 ? { ...cfg, CHANNELS: channels } : null;
}

export function loadEnvFile(): void {
  const file = path.join(ROOT, '.env');
  if (existsSync(file)) process.loadEnvFile(file);
}

const CHANNEL_KEYS: Record<Channel, (keyof Config)[]> = {
  instagram_carousel: ['IG_USER_ID', 'IG_ACCESS_TOKEN'],
  instagram_reel: ['IG_USER_ID', 'IG_ACCESS_TOKEN'],
  youtube_short: ['YT_CLIENT_ID', 'YT_CLIENT_SECRET', 'YT_REFRESH_TOKEN'],
  tiktok_notice: ['DISCORD_WEBHOOK_URL'],
};

export function missingKeys(cfg: Config, scope: 'generate' | 'publish'): string[] {
  const need = new Set<keyof Config>();
  if (scope === 'generate') need.add('GEMINI_API_KEY');
  if (scope === 'publish') for (const c of cfg.CHANNELS) for (const k of CHANNEL_KEYS[c]) need.add(k);
  // 承認モードは Discord に届かないと承認のしようがない
  if (cfg.MODE === 'approval') need.add('DISCORD_WEBHOOK_URL');
  return [...need].filter((k) => !cfg[k]);
}

export function requireKeys(cfg: Config, scope: 'generate' | 'publish'): void {
  const missing = missingKeys(cfg, scope);
  if (missing.length > 0) {
    throw new ConfigError(`必要な設定がありません: ${missing.join(', ')}（README のチェックリストを参照。使わない投稿先は CHANNELS から外せます）`);
  }
}

export function pagesBaseUrl(cfg: Config): string {
  if (cfg.PAGES_BASE_URL) return cfg.PAGES_BASE_URL.replace(/\/$/, '');
  if (!cfg.GITHUB_REPOSITORY) throw new ConfigError('GITHUB_REPOSITORY か PAGES_BASE_URL が必要です');
  const [owner = '', repo = ''] = cfg.GITHUB_REPOSITORY.split('/');
  const host = `${owner.toLowerCase()}.github.io`;
  return repo.toLowerCase() === host ? `https://${host}` : `https://${host}/${repo}`;
}
