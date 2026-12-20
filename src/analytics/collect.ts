import type { Config } from '../config.ts';
import { ApiError, errorMessage } from '../lib/errors.ts';
import { log } from '../lib/log.ts';
import { daysSince, type Store } from '../lib/state.ts';
import { Discord } from '../posters/discord.ts';
import { Instagram } from '../posters/instagram.ts';
import { YouTube } from '../posters/youtube.ts';
import type { Channel, HistoryEntry } from '../types.ts';
import { rescore } from './score.ts';
import { VARIANTS, markWinners } from './sequels.ts';

/** 投稿後48時間以降に1回だけ測る。毎日実行すれば48〜72時間の間に必ず測定される */
const MEASURE_FROM_DAYS = 2;
/** 実行が止まっていた場合の猶予。これより古いと、条件が違いすぎて比較にならない */
const MEASURE_UNTIL_DAYS = 7;

const MEASURED = ['instagram_carousel', 'instagram_reel', 'youtube_short'] as const;

export interface Target {
  entry: HistoryEntry;
  channel: Channel;
  remoteId: string;
  ageHours: number;
}

/** 承認待ちの時間を含めないよう、作成時刻ではなく投稿時刻から数える */
export function measurable(history: HistoryEntry[], measured: (id: string, c: Channel) => boolean, now = new Date()): Target[] {
  return history.flatMap((entry) =>
    MEASURED.flatMap((channel) => {
      const r = entry.channels[channel];
      if (r?.status !== 'done' || !r.remoteId || measured(entry.id, channel)) return [];
      const days = daysSince(r.at, now);
      return days >= MEASURE_FROM_DAYS && days <= MEASURE_UNTIL_DAYS ? [{ entry, channel, remoteId: r.remoteId, ageHours: Math.round(days * 24) }] : [];
    }),
  );
}

export async function analyze(cfg: Config, store: Store, now = new Date()): Promise<{ measured: number; queued: number }> {
  const [metrics, history, queue] = await Promise.all([store.metrics(), store.history(), store.queue()]);
  const targets = measurable(history, (id, c) => metrics.posts[id]?.channels[c] !== undefined, now);
  let measured = 0;

  const record = (t: Target, values: Record<string, number>) => {
    const { entry: h } = t;
    const p = (metrics.posts[h.id] ??= { offerId: h.offerId, hookType: h.hookType, category: h.category, updatedAt: '', channels: {} });
    p.channels[t.channel] = { ...values, ageHours: t.ageHours };
    p.updatedAt = now.toISOString();
    measured++;
  };
  const tolerate = (t: string, e: unknown) => {
    if (e instanceof ApiError && (e.kind === 'auth' || e.kind === 'rate')) throw e;
    // 削除された投稿や権限不足。次回また試し、7日を過ぎたらあきらめる
    log.warn(`${t} の数値を取得できません（続行）: ${errorMessage(e)}`);
  };

  try {
    if (cfg.IG_ACCESS_TOKEN && cfg.IG_USER_ID) {
      const ig = new Instagram(cfg);
      for (const t of targets.filter((x) => x.channel !== 'youtube_short')) {
        await ig.insights(t.remoteId).then((v) => record(t, v)).catch((e) => tolerate(`Instagram ${t.entry.id}`, e));
      }
    }
    const yt = targets.filter((x) => x.channel === 'youtube_short');
    if (yt.length > 0 && cfg.YT_REFRESH_TOKEN && cfg.YT_CLIENT_ID && cfg.YT_CLIENT_SECRET) {
      const client = new YouTube(cfg);
      for (let i = 0; i < yt.length; i += 50) {
        const part = yt.slice(i, i + 50);
        await client
          .statistics(part.map((t) => t.remoteId))
          .then((stats) => part.forEach((t) => stats.has(t.remoteId) && record(t, stats.get(t.remoteId)!)))
          .catch((e) => tolerate('YouTube', e));
      }
    }
  } finally {
    // 途中でAPIが止まっても、取れた分は残す
    rescore(metrics);
    await store.saveMetrics(metrics);
  }

  const added = markWinners(metrics, history, queue, now);
  if (added.length > 0) {
    await store.saveQueue(queue);
    await store.saveMetrics(metrics);
    const sources = [...new Map(added.map((a) => [a.sourceId, a])).values()];
    await new Discord(cfg).notice(
      `🏆 勝ちネタを${sources.length}件検出しました`,
      sources.map((s) => `「${s.hook}」（平均の${((metrics.posts[s.sourceId]?.score ?? 0) / 100).toFixed(1)}倍）\n→ ${Object.values(VARIANTS).map((v) => v.label).join('・')}を優先キューに追加`).join('\n\n'),
    );
  }
  log.info(`反応データ: ${measured}件を測定、続編${added.length}件を追加`);
  return { measured, queued: added.length };
}
