import type { Config } from '../config.ts';
import { instagramCta, isAd } from '../cta.ts';
import { truncate } from '../lib/text.ts';
import type { Content, Offer } from '../types.ts';

const cleanTag = (t: string) => t.normalize('NFKC').replace(/[^\p{L}\p{N}_ー]/gu, '');

/** 広告では #PR を必ず先頭に置く。LLM任せにせずコードで付ける */
export function hashtags(tags: string[], limit: number, ad = true): string[] {
  const rest = [...new Set(tags.map(cleanTag))].filter((t) => t && !/^(pr|ad|広告|プロモーション|shorts)$/i.test(t));
  const max = Math.min(limit, 8);
  return [...(ad ? ['#PR'] : []), ...rest.slice(0, Math.max(0, max - (ad ? 1 : 0))).map((t) => `#${t}`)];
}

/** 仕様や料金は変わるので、いつ確認した情報かを書く */
const asOf = (offer: Offer) => {
  const [y, m] = offer.factsCheckedAt.split('-').map(Number);
  return `${y}年${m}月に公式ページで確認した内容です。最新の条件は公式ページを見てください`;
};

/** 予備音声の利用条件で必要なクレジット。通常の音声では何も付かない */
const creditLine = (credit?: string) => (credit ? `\n${credit}` : '');

export function instagramCaption(cfg: Pick<Config, 'IG_HASHTAG_LIMIT' | 'COMMENT_DM'>, c: Content, offer: Offer, credit?: string): string {
  const cta = instagramCta(cfg, offer);
  const ad = isAd(offer);
  const guide =
    cta.kind === 'save'
      ? '見直すときのために保存しておくと便利です'
      : cta.kind === 'comment'
      ? `「${cta.keyword}」とコメントすると、リンクをDMで自動送信します\n届かないときはプロフィールのリンク【${cta.linkId}】から`
      : `詳細はプロフィールのリンク【${cta.linkId}】から`;
  const tail = `\n\n${guide}\n※${ad ? 'アフィリエイト広告を含みます。価格や条件は公式ページで確認してください' : asOf(offer)}${creditLine(credit)}\n\n${hashtags(c.hashtags, cfg.IG_HASHTAG_LIMIT, ad).join(' ')}`;
  const head = ad ? '【PR】' : '';
  // 景表法のステマ規制では、広告表示が「もっと見る」で隠れないことが重要なので冒頭に置く
  return `${head}${truncate(c.caption.trim(), 2200 - [...head, ...tail].length)}${tail}`;
}

export const tiktokCaption = (c: Content, credit?: string, ad = true): string =>
  `${ad ? '【PR】' : ''}${truncate(c.caption.trim(), 1500)}${creditLine(credit)}\n\n${hashtags(c.hashtags, 5, ad).join(' ')}`;

/** YouTube はタイトル・説明文の < > を拒否する */
const noAngle = (s: string) => s.replace(/[<>]/g, '');

export function youtubeMeta(c: Content, offer: Offer, credit?: string): { title: string; description: string; tags: string[] } {
  const ad = isAd(offer);
  const suffix = ad ? ' #Shorts #PR' : ' #Shorts';
  const intro = ad ? `【PR】この動画はアフィリエイト広告を含みます\n▼ 詳細はこちら\n${offer.affiliateUrl}\n\n` : '';
  const note = ad ? '価格や条件は変わることがあります。公式ページで確認してください' : asOf(offer);
  return {
    title: noAngle(truncate(c.video.title.replace(/#\S+/g, '').trim(), 100 - suffix.length)) + suffix,
    description: noAngle(
      `${intro}${truncate(c.caption.trim(), 1200)}\n\n※${note}${creditLine(credit)}\n\n${[...hashtags(c.hashtags, 7, ad), '#Shorts'].join(' ')}`,
    ),
    tags: c.hashtags.map(cleanTag).filter(Boolean),
  };
}
