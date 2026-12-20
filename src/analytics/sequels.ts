import { randomBytes } from 'node:crypto';
import { log } from '../lib/log.ts';
import { daysSince } from '../lib/state.ts';
import type { HistoryEntry, MetricsFile, Offer, Sequel } from '../types.ts';
import { MIN_POSTS_TO_JUDGE, WINNER_SCORE, scored } from './score.ts';

export const VARIANTS = {
  comparison: { label: '比較編', brief: '別の方法や今までのやり方と並べ、どちらがどんな人に合うかを比べる。比較対象は方法や状態にし、他社の商品名は出さない' },
  drawback: { label: 'デメリット検証編', brief: '弱点と注意点を主役にし、それでも合う人・やめたほうがいい人を分ける' },
  mistakes: { label: 'つまずき編', brief: '使い始めにつまずきやすい点と、その避け方を手順で示す' },
} as const;

const EXPIRY_DAYS = 30;
/** 同じ勝ちネタの続編が連続して、フィードが同じ話題で埋まるのを防ぐ */
const SPACING_DAYS = 1;

/** 平均の2倍以上の投稿を勝ちネタとして記録し、別角度の続編をキューに積む */
export function markWinners(metrics: MetricsFile, history: HistoryEntry[], queue: Sequel[], now = new Date()): Sequel[] {
  const ranked = scored(metrics);
  // 件数が少ないうちは平均そのものが当てにならない
  if (ranked.length < MIN_POSTS_TO_JUDGE) return [];
  const added: Sequel[] = [];
  for (const [id, p] of ranked) {
    if (p.score < WINNER_SCORE || p.winner) continue;
    const h = history.find((x) => x.id === id);
    if (!h) continue;
    p.winner = true;
    log.info(`勝ちネタ: ${h.hook}（スコア${p.score}）`);
    // 続編の続編までは作らない。同じネタの使い回しが際限なく続くため
    if (h.sequelOf) continue;
    for (const variant of Object.keys(VARIANTS) as (keyof typeof VARIANTS)[]) {
      added.push({ id: randomBytes(4).toString('hex'), sourceId: id, offerId: h.offerId, angle: h.angle, hook: h.hook, variant, queuedAt: now.toISOString(), status: 'queued' });
    }
  }
  queue.push(...added);
  return added;
}

export function nextSequel(queue: Sequel[], offers: Offer[], history: HistoryEntry[], now = new Date()): Sequel | null {
  return (
    queue.find((q) => {
      if (q.status !== 'queued' || daysSince(q.queuedAt, now) > EXPIRY_DAYS) return false;
      if (!offers.some((o) => o.id === q.offerId)) return false;
      return !history.some((h) => h.sequelOf === q.sourceId && daysSince(h.createdAt, now) < SPACING_DAYS);
    }) ?? null
  );
}
