import { sleep } from './lib/http.ts';
import { log } from './lib/log.ts';
import { SLOTS, type Slot } from './types.ts';

const HOUR = 3_600_000;
const JST = 9 * HOUR;
/** これより前なら、枠を待っているのではなく手動の実行とみなして待たない */
const MAX_WAIT = 75 * 60_000;

/** 枠の時刻（日本時間）までの残り。過ぎているか、まだ先すぎるときは 0 */
export function msUntilSlot(slot: Slot, now = new Date()): number {
  const { hour, minute } = SLOTS[slot];
  const midnight = Math.floor((now.getTime() + JST) / (24 * HOUR)) * 24 * HOUR - JST;
  const left = midnight + hour * HOUR + minute * 60_000 - now.getTime();
  return left > 0 && left <= MAX_WAIT ? left : 0;
}

/**
 * GitHub の定期実行は数分〜数十分遅れることがある。
 * 早めに起動して作り終えておき、投稿だけを枠の時刻に合わせる。
 */
export async function waitForSlot(slot: Slot | undefined): Promise<void> {
  const ms = slot ? msUntilSlot(slot) : 0;
  if (!slot || ms === 0) return;
  log.info(`${SLOTS[slot].label} まで ${Math.ceil(ms / 60_000)}分待って投稿します`);
  await sleep(ms);
}
