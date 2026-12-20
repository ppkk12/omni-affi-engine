export interface Rule {
  offerId: string;
  keyword: string;
  text: string;
}

export const normalize = (s: string): string => s.normalize('NFKC').toLowerCase().replace(/\s+/g, '');

export function parseRules(raw: string): Rule[] {
  const rules = JSON.parse(raw) as Rule[];
  for (const r of rules) {
    if (!r.offerId || !normalize(r.keyword ?? '') || !r.text) throw new Error('キーワード設定に空の項目があります');
    // Instagram のメッセージは UTF-8 で1000バイトまで
    if (new TextEncoder().encode(r.text).length > 1000) throw new Error(`${r.offerId} の本文が1000バイトを超えています`);
  }
  // 「AI議事録」と「議事録」のように重なる場合は、長いほうを優先する
  return rules.sort((a, b) => b.keyword.length - a.keyword.length);
}

export const match = (rules: Rule[], text: string): Rule | undefined => {
  const t = normalize(text);
  return rules.find((r) => t.includes(normalize(r.keyword)));
};
