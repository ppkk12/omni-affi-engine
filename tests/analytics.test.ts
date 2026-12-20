import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { analyze, measurable } from '../src/analytics/collect.ts';
import { fewShot, topPatterns } from '../src/analytics/patterns.ts';
import { rescore } from '../src/analytics/score.ts';
import { markWinners, nextSequel } from '../src/analytics/sequels.ts';
import { selectTopic } from '../src/collectors/select.ts';
import { Gemini } from '../src/generator/gemini.ts';
import { generateHook } from '../src/generator/hooks.ts';
import { generateContent } from '../src/generator/script.ts';
import { Store } from '../src/lib/state.ts';
import type { Channel, HistoryEntry, MetricsFile, Sequel } from '../src/types.ts';
import { book, mockServer, offerOf, reply, sample, testConfig, type Handler } from './helpers.ts';

const now = new Date('2026-12-20T00:00:00Z');
const hoursAgo = (h: number, base = now) => new Date(base.getTime() - h * 3_600_000).toISOString();
const post = (id: string, hours: number, over: Partial<HistoryEntry> = {}, base = now): HistoryEntry => ({
  id, createdAt: hoursAgo(hours + 24, base), offerId: 'ai-minutes-sample', category: 'ai', angle: `切り口${id}`, hook: `フック${id}`, hookType: 'loss',
  trendTitle: null, trendUrl: null, score: 90, status: 'published',
  channels: { instagram_carousel: { status: 'done', at: hoursAgo(hours, base), remoteId: `ig-${id}` }, youtube_short: { status: 'done', at: hoursAgo(hours, base), remoteId: `yt-${id}` } },
  structure: { cover: 'c', slides: ['compare: 比較'], scenes: ['hook: 冒頭'] }, ...over,
});
const metricsOf = (rows: Record<string, [reach: number, saved: number, likes?: number]>): MetricsFile => {
  const m: MetricsFile = { posts: {} };
  for (const [id, [reach, saved, likes = 0]] of Object.entries(rows)) {
    m.posts[id] = { offerId: 'ai-minutes-sample', hookType: 'loss', category: 'ai', updatedAt: '', channels: { instagram_carousel: { reach, saved, likes } } };
  }
  rescore(m);
  return m;
};
const closers: (() => Promise<void>)[] = [];
afterEach(async () => { await Promise.all(closers.splice(0).map((c) => c())); });
const serve = async (h: Handler) => { const s = await mockServer(h); closers.push(s.close); return s; };
const ok = (v: unknown) => ({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify(v) }] } }] });

describe('測定対象', () => {
  it('投稿から48時間以上7日以内で、未測定のものだけを選ぶ', () => {
    const h = [post('young', 47), post('ok', 49), post('late', 100), post('old', 24 * 8), post('done', 60)];
    const t = measurable(h, (id) => id === 'done', now);
    expect([...new Set(t.map((x) => x.entry.id))]).toEqual(['ok', 'late']);
    expect(t[0]).toMatchObject({ channel: 'instagram_carousel', remoteId: 'ig-ok', ageHours: 49 });
  });
});

describe('スコア', () => {
  it('同じリーチなら、いいねより保存が多い投稿が上', () => {
    const m = metricsOf({ saved: [2000, 60, 0], liked: [2000, 0, 60], mid: [2000, 20, 20] });
    expect(m.posts.saved!.score!).toBeGreaterThan(m.posts.mid!.score!);
    expect(m.posts.mid!.score!).toBeGreaterThan(m.posts.liked!.score!);
    expect(m.posts.saved!.saveRate).toBe(0.03);
  });
  it('表示が少ない投稿の偶然の高保存率を、勝ちネタにしない', () => {
    const base = Object.fromEntries([1, 2, 3, 4].map((i) => [`p${i}`, [2000, 20] as [number, number]]));
    expect(metricsOf({ ...base, tiny: [20, 2] }).posts.tiny!.score!).toBeLessThan(200);
    expect(metricsOf({ ...base, big: [4000, 200] }).posts.big!.score!).toBeGreaterThanOrEqual(200);
  });
});

describe('勝ちネタと続編', () => {
  const rows = { p1: [2000, 20], p2: [2000, 20], p3: [2000, 20], p4: [2000, 20], win: [4000, 200] } as Record<string, [number, number]>;
  const history = Object.keys(rows).map((id) => post(id, 60));

  it('平均の2倍以上だけを勝ちにし、別角度の続編を1回だけ積む', () => {
    const m = metricsOf(rows);
    const q: Sequel[] = [];
    expect(markWinners(m, history, q, now).map((s) => [s.sourceId, s.variant])).toEqual([['win', 'comparison'], ['win', 'drawback'], ['win', 'mistakes']]);
    expect(m.posts.win!.winner).toBe(true);
    expect(markWinners(m, history, q, now)).toEqual([]);
  });
  it('5件未満では判定しない。続編の続編も作らない', () => {
    expect(markWinners(metricsOf({ a: [2000, 5], b: [2000, 5], win: [4000, 200] }), history, [], now)).toEqual([]);
    expect(markWinners(metricsOf(rows), history.map((h) => ({ ...h, sequelOf: 'x' })), [], now)).toEqual([]);
  });
  it('同じ勝ちネタの続編は1日空け、使えない案件と期限切れは飛ばす', () => {
    const q: Sequel[] = [];
    markWinners(metricsOf(rows), history, q, now);
    expect(nextSequel(q, book.offers, history, now)?.variant).toBe('comparison');
    expect(nextSequel(q, book.offers, [post('s', 0, { createdAt: hoursAgo(3), sequelOf: 'win' })], now)).toBeNull();
    expect(nextSequel(q, [], history, now)).toBeNull();
    expect(nextSequel(q, book.offers, history, new Date(now.getTime() + 31 * 86_400_000))).toBeNull();
  });
  it('続編キューを通常のネタより優先し、元ネタの言い換えは避ける', async () => {
    const c = (angle: string) => ({ offerId: 'ai-minutes-sample', trendId: '', angle, pain: 'p' });
    const s = await serve((_, res) => reply(res, 200, ok({ candidates: [c('切り口win'), c('手書きと自動要約の違いを比べる'), c('別案')] })));
    const cfg = testConfig({ GEMINI_API_KEY: 'k', GEMINI_BASE_URL: s.url });
    const q: Sequel[] = [];
    const m = metricsOf(rows);
    markWinners(m, history, q, now);
    const t = await selectTopic(new Gemini(cfg), cfg, { offers: book.offers, trends: [], history, metrics: m, queue: q.map((x) => ({ ...x, queuedAt: new Date().toISOString() })) });
    expect(t).toMatchObject({ angle: '手書きと自動要約の違いを比べる', sequel: { sourceId: 'win', variant: 'comparison' } });
    expect(s.calls[0]!.body.toString()).toContain('比較編');
    expect(s.calls).toHaveLength(1);
  });
});

describe('Few-Shot', () => {
  it('上位3件を良い順に選び、平均未満は使わない', () => {
    const rows = { a: [2000, 60], b: [2000, 50], c: [2000, 40], d: [2000, 30], low: [2000, 1] } as Record<string, [number, number]>;
    const top = topPatterns(metricsOf(rows), Object.keys(rows).map((id) => post(id, 60)));
    expect(top.map((t) => t.hook)).toEqual(['フックa', 'フックb', 'フックc']);
    expect(topPatterns(metricsOf({ a: [2000, 60], b: [2000, 1] }), [post('a', 60)])).toEqual([]);
    expect(fewShot([])).toBe('');
  });
  it('フックと台本のプロンプトに、フック・切り口・構成が入る', async () => {
    const s = await serve((c, res) => reply(res, 200, ok('hooks' in c.json.generationConfig.responseJsonSchema.properties
      ? { hooks: ['loss', 'contrarian', 'number', 'experience', 'breaking'].map((type) => ({ type, text: 'その議事録、まだ手で書いてる？', stopPower: 5, specificity: 5 })) } : sample('ai'))));
    const cfg = testConfig({ GEMINI_API_KEY: 'k', GEMINI_BASE_URL: s.url });
    const g = new Gemini(cfg);
    const topic = { offer: offerOf('ai-minutes-sample'), trend: null, angle: 'a', pain: 'p', examples: [{ score: 240, saveRate: 0.05, hook: '勝ったフック', hookType: 'loss', angle: '勝った切り口', structure: { cover: 'c', slides: ['compare: 比較'], scenes: ['hook: 冒頭'] } }] };
    const hook = await generateHook(g, topic, { pharma: false, metrics: { posts: {} }, pastHooks: [] });
    await generateContent(g, topic, hook);
    expect(s.calls).toHaveLength(2);
    for (const c of s.calls) for (const w of ['勝ったフック', '勝った切り口', 'compare: 比較', '保存率5.0%']) expect(c.json.contents[0].parts[0].text).toContain(w);
  });
});

it('APIから回収 → metrics.json → 勝ち判定 → queue.json まで通る', async () => {
  const real = new Date();
  const s = await serve((c, res) => {
    if (c.path === '/token') return reply(res, 200, { access_token: 'at' });
    if (c.path === '/youtube/v3/videos') return reply(res, 200, { items: c.query.get('id')!.split(',').map((id) => ({ id, statistics: { viewCount: '1000', likeCount: id === 'yt-win' ? '90' : '10', commentCount: '1' } })) });
    if (c.path.endsWith('/insights')) {
      if (c.path.includes('ig-gone')) return reply(res, 400, { error: { code: 100, message: 'not found' } });
      const win = c.path.includes('ig-win');
      return reply(res, 200, { data: [['reach', 3000], ['saved', win ? 240 : 20], ['likes', 30], ['comments', 3]].map(([name, value]) => ({ name, values: [{ value }] })) });
    }
    reply(res, 200, {});
  });
  const cfg = testConfig({ DATA_DIR: mkdtempSync(path.join(tmpdir(), 'omni-an-')), IG_API_BASE: s.url, IG_USER_ID: '1', IG_ACCESS_TOKEN: 't', YT_API_BASE: s.url, YT_OAUTH_BASE: s.url, YT_CLIENT_ID: 'a', YT_CLIENT_SECRET: 'b', YT_REFRESH_TOKEN: 'c', DISCORD_WEBHOOK_URL: `${s.url}/hook` });
  const store = new Store(cfg);
  for (const id of ['a', 'b', 'c', 'd', 'win', 'gone']) await store.upsertHistory(post(id, 50, {}, real));
  expect(await analyze(cfg, store)).toEqual({ measured: 11, queued: 3 });
  const m = await store.metrics();
  expect(m.posts.win).toMatchObject({ winner: true, saveRate: 0.08, channels: { instagram_carousel: { saved: 240, ageHours: 50 }, youtube_short: { views: 1000, likes: 90 } } });
  expect(await store.queue()).toHaveLength(3);
  expect(s.calls.some((c) => c.path === '/hook')).toBe(true);
  // 測定は1投稿につき1回。失敗した投稿だけ次回また試す
  const before = s.calls.length;
  expect((await analyze(cfg, store)).measured).toBe(0);
  expect(s.calls.slice(before).every((c) => c.path.includes('ig-gone'))).toBe(true);
});
