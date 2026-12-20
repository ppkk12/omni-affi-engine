import type { Channel, HookType, MetricsFile, PostMetrics } from '../types.ts';

/**
 * スコアは「自分のアカウントの平均 = 100」とする相対値。
 * 保存・コメント・いいねを重みづけした反応率を、投稿先ごとの平均と比べる。
 */
const WEIGHT = { saved: 5, shares: 3, comments: 2, likes: 1 } as const;
/** 投稿先ごとの比重。保存率が測れる Instagram を重く見る */
const CHANNEL_WEIGHT: Partial<Record<Channel, number>> = { instagram_carousel: 0.45, instagram_reel: 0.35, youtube_short: 0.2 };
/**
 * 表示が少ない投稿は、たまたま数件保存されただけで高得点になる。
 * 「平均的な反応の閲覧者が200人いた」とみなして混ぜ、母数が増えるまで平均側に寄せる。
 */
const PRIOR_VIEWS = 200;

export const MIN_POSTS_TO_JUDGE = 5;
export const WINNER_SCORE = 200;
const MIN_POSTS_TO_LEARN = 3;

type Values = Record<string, number>;
export const audience = (v: Values): number => v.reach ?? v.views ?? 0;
/** 最重要指標。保存数が取れない投稿先では null */
export const saveRate = (v: Values): number | null => (v.reach && v.saved !== undefined ? v.saved / v.reach : null);
const weighted = (v: Values): number => Object.entries(WEIGHT).reduce((s, [k, w]) => s + (v[k] ?? 0) * w, 0);

export function rescore(metrics: MetricsFile): void {
  const posts = Object.values(metrics.posts);
  const mean: Partial<Record<Channel, number>> = {};
  for (const c of Object.keys(CHANNEL_WEIGHT) as Channel[]) {
    const all = posts.flatMap((p) => (p.channels[c] ? [p.channels[c]] : []));
    const views = all.reduce((s, v) => s + audience(v), 0);
    const total = all.reduce((s, v) => s + weighted(v), 0);
    if (views > 0 && total > 0) mean[c] = total / views;
  }
  for (const p of posts) {
    let sum = 0;
    let weight = 0;
    for (const [c, w] of Object.entries(CHANNEL_WEIGHT) as [Channel, number][]) {
      const v = p.channels[c];
      const m = mean[c];
      if (!v || !m || audience(v) === 0) continue;
      const rate = (weighted(v) + m * PRIOR_VIEWS) / (audience(v) + PRIOR_VIEWS);
      sum += (rate / m) * w;
      weight += w;
    }
    p.score = weight > 0 ? Math.round((sum / weight) * 100) : null;
    const rates = Object.values(p.channels).map(saveRate).filter((r) => r !== null);
    p.saveRate = rates.length > 0 ? Number((rates.reduce((s, r) => s + r, 0) / rates.length).toFixed(4)) : null;
  }
}

export const scored = (metrics: MetricsFile): [string, PostMetrics & { score: number }][] =>
  Object.entries(metrics.posts).filter((e): e is [string, PostMetrics & { score: number }] => typeof e[1].score === 'number');

/** 条件に合う投稿の平均スコアを 1.0 = 平均 の比率で返す。標本が3件未満なら null */
export function relativeScore(metrics: MetricsFile, pick: (p: PostMetrics) => boolean): number | null {
  const s = scored(metrics).map(([, p]) => p).filter(pick).map((p) => p.score);
  return s.length >= MIN_POSTS_TO_LEARN ? Math.min(s.reduce((a, b) => a + b, 0) / s.length / 100, 3) : null;
}

export const hookScore = (metrics: MetricsFile, type: HookType): number | null => relativeScore(metrics, (p) => p.hookType === type);
