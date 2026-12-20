import type { Config } from './config.ts';
import { exec } from './lib/exec.ts';
import { log } from './lib/log.ts';
import { daysSince, type Store } from './lib/state.ts';
import { Discord } from './posters/discord.ts';
import { Instagram, isInstagramLoginToken } from './posters/instagram.ts';

/** 期限切れの下書きを失効させ、まだ必要なメディアのIDを返す */
export async function expireDrafts(cfg: Config, store: Store, now = new Date()): Promise<string[]> {
  const keep: string[] = [];
  const history = await store.history();
  for (const id of await store.draftIds()) {
    const entry = history.find((h) => h.id === id);
    if (entry && daysSince(entry.createdAt, now) < cfg.MEDIA_RETENTION_DAYS && entry.status !== 'rejected') {
      keep.push(id);
      continue;
    }
    if (entry?.status === 'pending') {
      entry.status = 'expired';
      await store.upsertHistory(entry);
    }
    await store.removeDraft(id);
  }
  return keep;
}

/** Instagram の長期トークンを延長し、GitHub Secret を差し替える */
export async function refreshInstagramToken(cfg: Config): Promise<void> {
  if (!cfg.IG_ACCESS_TOKEN || !isInstagramLoginToken(cfg.IG_ACCESS_TOKEN)) {
    log.info('Instagram Login のトークンではないため、延長は不要です');
    return;
  }
  const discord = new Discord(cfg);
  if (!cfg.GH_SECRETS_PAT || !cfg.GITHUB_REPOSITORY) {
    await discord.notice('Instagramトークンの自動延長が未設定です', 'GH_SECRETS_PAT が未設定のため延長できません。60日以内に IG_ACCESS_TOKEN を手動で差し替えてください（README 参照）。');
    return;
  }
  const { token, expiresInDays } = await new Instagram(cfg).refreshToken();
  if (process.env.GITHUB_ACTIONS) console.log(`::add-mask::${token}`);
  await exec('gh', ['secret', 'set', 'IG_ACCESS_TOKEN', '--repo', cfg.GITHUB_REPOSITORY], { input: token, env: { GH_TOKEN: cfg.GH_SECRETS_PAT } });
  log.info(`Instagramトークンを延長しました（残り${expiresInDays}日）`);
}
