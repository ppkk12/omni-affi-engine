/** 全角英数・記号のゆれを吸収する */
export const normalize = (s: string): string =>
  s.normalize('NFKC').toLowerCase().replace(/[\s、。,.!?！？「」『』【】()\[\]・:：\-ー~〜]/g, '');

export const charCount = (s: string): number => [...s.replace(/\s/g, '')].length;

function bigrams(s: string): Map<string, number> {
  const chars = [...normalize(s)];
  const m = new Map<string, number>();
  for (let i = 0; i < chars.length - 1; i++) {
    const g = `${chars[i]}${chars[i + 1]}`;
    m.set(g, (m.get(g) ?? 0) + 1);
  }
  return m;
}

/** 文字bigramのDice係数。日本語を形態素解析なしで比べるための近似 (0〜1) */
export function similarity(a: string, b: string): number {
  if (normalize(a) === normalize(b)) return 1;
  const x = bigrams(a);
  const y = bigrams(b);
  const total = [...x.values(), ...y.values()].reduce((s, n) => s + n, 0);
  if (total === 0) return 0;
  let hit = 0;
  for (const [g, n] of x) hit += Math.min(n, y.get(g) ?? 0);
  return (2 * hit) / total;
}

export const truncate = (s: string, max: number): string => {
  const chars = [...s];
  return chars.length <= max ? s : `${chars.slice(0, max - 1).join('')}…`;
};

export const escapeHtml = (s: string): string =>
  s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
