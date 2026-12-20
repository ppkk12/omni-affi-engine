import type { Content, HistoryEntry, MetricsFile, PostStructure } from '../types.ts';
import { scored } from './score.ts';

export interface Exemplar {
  score: number;
  saveRate: number | null;
  hook: string;
  hookType: string;
  angle: string;
  structure: PostStructure | null;
}

/** 下書きは数日で消えるので、学習に必要な骨組みだけ履歴に残す */
export function structureOf(c: Content): PostStructure {
  return {
    cover: c.carousel.cover.title,
    slides: c.carousel.slides.map((s) => `${s.layout}: ${s.heading}`),
    scenes: c.video.scenes.map((s) => `${s.visual.layout}: ${s.visual.heading}`),
  };
}

/** 平均以上だった投稿の上位3件。比べる材料が3件たまるまでは何も返さない */
export function topPatterns(metrics: MetricsFile, history: HistoryEntry[], limit = 3): Exemplar[] {
  const ranked = scored(metrics);
  if (ranked.length < 3) return [];
  return ranked
    .filter(([, p]) => p.score >= 100)
    .sort((a, b) => b[1].score - a[1].score)
    .flatMap(([id, p]) => {
      const h = history.find((x) => x.id === id);
      return h ? [{ score: p.score, saveRate: p.saveRate ?? null, hook: h.hook, hookType: h.hookType, angle: h.angle, structure: h.structure ?? null }] : [];
    })
    .slice(0, limit);
}

export function fewShot(examples: Exemplar[]): string {
  if (examples.length === 0) return '';
  const body = examples
    .map((e, i) => {
      const s = e.structure;
      return `## お手本${i + 1}（平均を100として${e.score}${e.saveRate === null ? '' : `、保存率${(e.saveRate * 100).toFixed(1)}%`}）
- フック(${e.hookType}): ${e.hook}
- 切り口: ${e.angle}${s ? `\n- カルーセル構成: ${s.slides.join(' → ')}\n- 動画構成: ${s.scenes.join(' → ')}` : ''}`;
    })
    .join('\n');
  return `
# 勝ちパターン（このアカウントで実際に反応が良かった投稿）
${body}

お手本からは「型」だけを学ぶ。フックの構文、見せる順番、具体性の出し方をまねる。
文言・商品・数値は流用しない。お手本にある数値は今回の案件の事実ではない。
`;
}
