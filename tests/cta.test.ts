import { describe, expect, it } from 'vitest';
import { loadOffers } from '../src/collectors/offers.ts';
import { instagramCta } from '../src/cta.ts';
import { instagramCaption, tiktokCaption, youtubeMeta } from '../src/generator/caption.ts';
import { carouselPages } from '../src/media/templates.ts';
import { dmRules } from '../src/tools/dm-keywords.ts';
import { book, offerOf, sample, testConfig } from './helpers.ts';

const offer = offerOf('ai-minutes-sample', { status: 'active' });
const on = testConfig({ COMMENT_DM: 'true' });

describe('コメント誘導', () => {
  it('Workerの準備ができるまで（COMMENT_DM=false）は、案件に設定があっても使わない', () => {
    expect(instagramCta(testConfig(), offer).kind).toBe('profile');
    expect(instagramCta(on, offer)).toMatchObject({ kind: 'comment', keyword: '議事録' });
    const { commentDm: _, ...plain } = offer;
    expect(instagramCta(on, plain).kind).toBe('profile');
  });
  it('Instagramだけがコメント誘導になり、YouTubeとTikTokには出ない', () => {
    const c = sample('ai');
    const cap = instagramCaption(on, c, offer);
    expect(cap).toContain('「議事録」とコメントすると');
    expect(cap).toContain('自動送信');
    expect(cap.startsWith('【PR】')).toBe(true);
    for (const t of [youtubeMeta(c, offer).description, tiktokCaption(c), instagramCaption(testConfig(), c, offer)]) expect(t).not.toContain('とコメント');
    const pages = carouselPages(c.carousel, { cat: book.categories.ai!, brand: '', profileLinkId: '01', commentKeyword: '議事録' });
    expect(pages.at(-1)).toContain('<mark>議事録</mark>');
  });
  it('DMの本文にはPR表記とリンクが入り、active の案件だけが対象', () => {
    const [r] = dmRules([offer, offerOf('ai-minutes-sample')]);
    expect(dmRules([offer, offerOf('ai-minutes-sample')])).toHaveLength(1);
    expect(r!.text.startsWith('【PR・自動送信】')).toBe(true);
    expect(r!.text).toContain(offer.affiliateUrl);
    expect(() => dmRules([{ ...offer, affiliateUrl: `https://example.com/${'a'.repeat(900)}` }])).toThrow(/1000バイト/);
  });
  it('案件どうしのキーワードが含み合う設定は読み込み時に止める', async () => {
    const load = (keyword: string) => loadOffers(testConfig({ OFFERS_JSON: JSON.stringify({ categories: book.categories, offers: [offer, { ...offer, id: 'other', commentDm: { keyword } }] }) }));
    await expect(load('AI議事録')).rejects.toThrow(/重なっています/);
    await expect(load('充電器')).resolves.toBeTruthy();
    await expect(load('a b')).rejects.toThrow();
  });
});
