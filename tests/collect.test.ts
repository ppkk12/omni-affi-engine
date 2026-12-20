import { describe, expect, it } from 'vitest';
import { usableOffers } from '../src/collectors/offers.ts';
import { isDuplicate, rankOffers, relevantTrends, selectTopic } from '../src/collectors/select.ts';
import { parseFeed } from '../src/collectors/trends.ts';
import { Gemini } from '../src/generator/gemini.ts';
import type { HistoryEntry, Trend } from '../src/types.ts';
import { book, mockServer, offerOf, reply, testConfig } from './helpers.ts';

const now = new Date('2026-12-20T00:00:00Z');
const entry = (offerId: string, angle: string, daysAgo: number): HistoryEntry => ({
  id: `${offerId}-${daysAgo}`, createdAt: new Date(Date.now() - daysAgo * 86_400_000).toISOString(), offerId, category: 'ai', angle, hook: angle,
  hookType: 'loss', trendTitle: null, trendUrl: null, score: 90, status: 'published', channels: {},
});
const trend = (title: string): Trend => ({ id: title, kind: 'news', source: 's', title, summary: '', url: 'https://a.jp', publishedAt: null });

describe('フィード解析', () => {
  it('RSS2.0 / RDF / Atom を読み、古い記事と不正なリンクを捨てる', () => {
    const rss = `<rss><channel><item><title><![CDATA[新しい<b>AI</b>]]></title><link>https://a.jp/1</link><pubDate>Sat, 19 Dec 2026 10:00:00 +0900</pubDate><description>&lt;p&gt;本文&lt;/p&gt;</description></item><item><title>古い</title><link>https://a.jp/2</link><pubDate>Tue, 01 Dec 2026 10:00:00 +0900</pubDate></item><item><title>危険</title><link>javascript:alert(1)</link></item></channel></rss>`;
    expect(parseFeed(rss, 's', now).map((t) => [t.title, t.summary])).toEqual([['新しい AI', '本文']]);
    const rdf = `<rdf:RDF xmlns:rdf="r" xmlns:dc="d"><item rdf:about="https://b.jp/1"><title>RDF</title><link>https://b.jp/1</link><dc:date>2026-12-19T12:00:00+09:00</dc:date></item></rdf:RDF>`;
    expect(parseFeed(rdf, 's', now)).toHaveLength(1);
    const atom = `<feed><entry><title type="html">Atom</title><link rel="alternate" href="https://c.jp/1"/><updated>2026-12-19T12:00:00Z</updated></entry></feed>`;
    expect(parseFeed(atom, 's', now)[0]).toMatchObject({ title: 'Atom', url: 'https://c.jp/1' });
  });
});

describe('案件選定', () => {
  it('sample・仮URL・確認日が古い案件は本番で使わない', () => {
    const good = offerOf('ai-minutes-sample', { id: 'good', status: 'active', affiliateUrl: 'https://px.a8.net/x' });
    const list = [offerOf('ai-minutes-sample'), { ...good, id: 'dummy', affiliateUrl: 'https://example.com/x' }, { ...good, id: 'old', factsCheckedAt: '2026-01-01' }, good];
    expect(usableOffers(list, { dry: false, maxAgeDays: 90, now }).map((o) => o.id)).toEqual(['good']);
    expect(() => usableOffers(book.offers, { dry: false, maxAgeDays: 90, now })).toThrow(/active/);
    expect(usableOffers(book.offers, { dry: true, maxAgeDays: 90, now })).toHaveLength(3);
  });
  it('使ったばかりの案件は後回しにし、トレンドと重なる案件を上げる', () => {
    expect(rankOffers(book.offers, [], [entry('ai-minutes-sample', 'a', 0.5)], { posts: {} }, 2).at(-1)!.id).toBe('ai-minutes-sample');
    expect(relevantTrends(offerOf('gadget-charger-sample'), [trend('新型USB-C充電器'), trend('天気予報')], 5)).toHaveLength(1);
  });
  it('言い回しを変えただけのネタは重複とみなす', () => {
    const past = ['会議後に議事録を書く残業をなくす方法'];
    expect(isDuplicate('会議後に議事録を書く残業をなくす', past)).toBe(true);
    expect(isDuplicate('録音の同意を取るときの伝え方', past)).toBe(false);
  });
  it('過去30日と似た案を飛ばし、31日前のものは再利用できる', async () => {
    const c = (angle: string) => ({ offerId: 'ai-minutes-sample', trendId: '', angle, pain: 'p' });
    const body = { candidates: [c('会議後の議事録残業をなくす'), c('録音の同意をスムーズに取る伝え方'), c('聞き逃した発言を検索で探す')] };
    const s = await mockServer((_, res) => reply(res, 200, { candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify(body) }] } }] }));
    const cfg = testConfig({ GEMINI_API_KEY: 'k', GEMINI_BASE_URL: s.url });
    const run = (days: number) => selectTopic(new Gemini(cfg), cfg, { offers: book.offers, trends: [], history: [entry('ai-minutes-sample', '会議後の議事録残業をなくす', days)], metrics: { posts: {} } });
    expect((await run(5)).angle).toBe('録音の同意をスムーズに取る伝え方');
    expect((await run(31)).angle).toBe('会議後の議事録残業をなくす');
    // 単価やアフィリエイトURLはLLMに送らない
    expect(s.calls[0]!.body.toString()).not.toMatch(/payoutYen|example\.com\/aff/);
    await s.close();
  });
});
