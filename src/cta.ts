import type { Config } from './config.ts';
import type { Line, Offer } from './types.ts';

/** comment は Instagram だけで使える誘導。YouTube と TikTok には常に profile を使う */
/** 広告リンクがある案件だけが広告。PR表記の有無はこの1か所で決まり、AIには判断させない */
export const isAd = (offer: Pick<Offer, 'affiliateUrl'>): boolean => !!offer.affiliateUrl;

export type Cta = { kind: 'save' } | { kind: 'profile'; linkId: string } | { kind: 'comment'; linkId: string; keyword: string };

/** 広告でないネタでは、リンクへ誘導せず保存だけを勧める */
export const profileCta = (offer: Pick<Offer, 'profileLinkId' | 'affiliateUrl'>): Cta => (isAd(offer) ? { kind: 'profile', linkId: offer.profileLinkId } : { kind: 'save' });

/**
 * DMを送るWorkerが動いていないのに「コメントで送ります」と書くと、届かない約束になる。
 * そのため案件の設定に加えて、COMMENT_DM=true を人間が明示したときだけ有効にする。
 */
export const instagramCta = (cfg: Pick<Config, 'COMMENT_DM'>, offer: Offer): Cta =>
  cfg.COMMENT_DM && offer.commentDm ? { kind: 'comment', linkId: offer.profileLinkId, keyword: offer.commentDm.keyword } : profileCta(offer);

export function ctaLine(cta: Cta): { heading: string; spoken: Line } {
  if (cta.kind === 'save') return { heading: '保存しておくと、あとで見返せる', spoken: { text: '保存しておけば\n見直す日に役立ちます', emphasis: ['保存'] } };
  return cta.kind === 'comment'
    ? { heading: `「${cta.keyword}」とコメントでリンクを送ります`, spoken: { text: `「${cta.keyword}」とコメントすると\nリンクをDMで送ります`, emphasis: [cta.keyword] } }
    : { heading: `詳細はプロフィールのリンク【${cta.linkId}】から`, spoken: { text: '詳しくはプロフィールの\nリンクから確認できます', emphasis: ['プロフィール'] } };
}
