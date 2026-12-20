import { isAd } from '../cta.ts';
import { purposeOf, type HistoryEntry, type Offer, type Purpose, type Sequel } from '../types.ts';

/** 収益系の割合。残りが集客系 */
export const REVENUE_SHARE = 0.3;
const WINDOW = 10;
/** 収益系の投稿のあいだに、少なくともこれだけ集客系をはさむ */
const MIN_GAP = 2;

export const BRIEFS: Record<Purpose, string> = {
  reach: `集客（保存とフォローを増やす）
- 無料ツールの使い方、時短の比較、損得の計算のどれかに絞る
- 見た人が今日そのまま試せる内容にする。売り込みや申し込みの誘導はしない`,
  revenue: `収益（案件を1つだけ深掘りする）
- 料金と条件を先に見せ、向く人と向かない人を分ける
- 弱点の検証を話の中心に置く。良い点だけを並べない`,
};

/** 直近10本の中で収益系が3割になるように、次の1本の役割を決める */
export function nextPurpose(history: HistoryEntry[]): Purpose {
  const past = history
    .filter((h) => h.purpose && h.status !== 'rejected' && h.status !== 'expired')
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    .map((h) => h.purpose)
    .slice(-(WINDOW - 1));
  if (past.slice(-MIN_GAP).includes('revenue')) return 'reach';
  const revenue = past.filter((p) => p === 'revenue').length;
  // 浮動小数の誤差で、ちょうど3割のときに取りこぼさないようにする
  return revenue + 1 <= REVENUE_SHARE * (past.length + 1) + 1e-9 ? 'revenue' : 'reach';
}

/** 役割に合うネタだけに絞る。片方しか登録がないときは、あるものを使って投稿を続ける */
export function planMix(offers: Offer[], history: HistoryEntry[]): { purpose: Purpose; pool: Offer[] } {
  const due = nextPurpose(history);
  const pool = offers.filter((o) => purposeOf(o) === due);
  return pool.length > 0 ? { purpose: due, pool } : { purpose: 'reach', pool: offers };
}

export const sequelPurpose = (q: Sequel, offers: Offer[]): Purpose => {
  const offer = offers.find((o) => o.id === q.offerId);
  return q.variant === 'drawback' && offer && isAd(offer) ? 'revenue' : 'reach';
};
