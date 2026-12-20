import { KillSwitchActiveError, type ApiError } from '../lib/errors.ts';
import { log } from '../lib/log.ts';
import type { Store } from '../lib/state.ts';
import type { Discord } from './discord.ts';

const RATE_PAUSE_HOURS = 24;

export async function assertNotKilled(store: Store, now = new Date()): Promise<void> {
  const k = await store.kill();
  if (!k.active) return;
  if (k.autoResumeAt && new Date(k.autoResumeAt) <= now) {
    log.info('Kill Switch: レート制限の待機期間が過ぎたので自動復帰します');
    await store.saveKill({ active: false });
    return;
  }
  throw new KillSwitchActiveError(
    `Kill Switch 作動中 (${k.service} / ${k.trippedAt}): ${k.reason}\n${k.autoResumeAt ? `${k.autoResumeAt} に自動復帰します` : '原因を直してから resume を実行してください'}`,
  );
}

export async function trip(store: Store, discord: Discord, err: ApiError, now = new Date()): Promise<void> {
  const auto = err.kind === 'rate';
  const autoResumeAt = auto ? new Date(now.getTime() + RATE_PAUSE_HOURS * 3_600_000).toISOString() : null;
  // 通知より先に停止状態を保存する。通知に失敗しても止まっていることを優先
  await store.saveKill({ active: true, service: err.service, reason: err.message.slice(0, 500), trippedAt: now.toISOString(), autoResumeAt });
  log.error(`Kill Switch 作動: ${err.message}`);
  const cause = { rate: 'レート制限', auth: 'トークン失効・認証エラー', forbidden: '権限エラー・アカウント制限' }[err.kind as 'rate' | 'auth' | 'forbidden'];
  await discord.alert(
    `緊急停止: ${err.service} の${cause}`,
    `${err.message}\n\n**以後の生成と投稿をすべて停止しました。**\n${auto ? `${RATE_PAUSE_HOURS}時間後に自動で再開します。` : '原因を直したあと、GitHub Actions の publish ワークフローを action=resume で実行すると再開します。'}`,
  );
}
