import { mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { nextPurpose, planMix } from '../src/collectors/mix.ts';
import { loadOffers, usableOffers } from '../src/collectors/offers.ts';
import { selectTopic } from '../src/collectors/select.ts';
import { ROOT, forSlot, loadConfig } from '../src/config.ts';
import { instagramCta, isAd } from '../src/cta.ts';
import { instagramCaption, tiktokCaption, youtubeMeta } from '../src/generator/caption.ts';
import { Gemini } from '../src/generator/gemini.ts';
import { lintContent } from '../src/generator/rules.ts';
import { Store } from '../src/lib/state.ts';
import { carouselPages, headerPage, scenePage } from '../src/media/templates.ts';
import { YouTube } from '../src/posters/youtube.ts';
import { publishDraft } from '../src/publish.ts';
import { msUntilSlot } from '../src/slot.ts';
import { OfferSchema, type HistoryEntry, type Purpose } from '../src/types.ts';
import { mockServer, offerOf, reply, sample, testConfig, type Handler } from './helpers.ts';

const prod = await loadOffers({ OFFERS_JSON: undefined });
const free = prod.offers.find((o) => o.id === 'subsc-audit')!;
const ad = offerOf('ai-minutes-sample', { id: 'ad', status: 'active', affiliateUrl: 'https://px.a8.net/x', category: 'ai', commentDm: undefined });
const entry = (i: number, over: Partial<HistoryEntry> = {}): HistoryEntry => ({
  id: `h${i}`, createdAt: new Date(Date.UTC(2026, 11, 1) + i * 43_200_000).toISOString(), offerId: 'x', category: 'ai', angle: `a${i}`, hook: 'h', hookType: 'loss',
  trendTitle: null, trendUrl: null, score: 90, status: 'published', channels: {}, ...over,
});
const closers: (() => Promise<void>)[] = [];
afterEach(async () => { await Promise.all(closers.splice(0).map((c) => c())); });
const serve = async (h: Handler) => { const s = await mockServer(h); closers.push(s.close); return s; };
const read = (f: string) => readFileSync(path.join(ROOT, f), 'utf8');

describe('本番の設定', () => {
  it('全カテゴリがダーク・シアンかライム・Keita で統一されている', () => {
    expect(Object.keys(prod.categories)).toEqual(['ai', 'saving', 'vpn', 'time']);
    for (const c of Object.values(prod.categories)) {
      expect(c).toMatchObject({ theme: 'dark', voice: 'ja-JP-KeitaNeural' });
      expect(['#22D3EE', '#A3E635']).toContain(c.accent);
    }
  });
  it('公開ファイルに、提携案件のリンクも単価も入っていない', () => {
    for (const o of prod.offers.filter((x) => x.status !== 'sample')) expect([o.affiliateUrl, o.payoutYen]).toEqual([undefined, 0]);
    expect(usableOffers(prod.offers, { dry: false, maxAgeDays: 90, now: new Date('2026-12-21') }).length).toBeGreaterThanOrEqual(8);
    expect(usableOffers(prod.offers, { dry: true, maxAgeDays: 90, now: new Date('2026-12-21') }).some((o) => o.status === 'sample')).toBe(false);
  });
  it('初期値は承認モードで、DM自動返信はオフ', () => {
    expect(loadConfig({ MODE: '', COMMENT_DM: '' })).toMatchObject({ MODE: 'approval', COMMENT_DM: false });
    expect(read('.env.example')).toMatch(/^MODE=approval$/m);
    expect(read('.env.example')).toMatch(/^COMMENT_DM=false$/m);
  });
  it('Windows固有のパスと回避用の変数が、公開される設定に入っていない', () => {
    const files = ['.env.example', 'package.json', 'requirements.txt', 'scripts/commit-state.sh', 'scripts/tts.py', ...readdirSync(path.join(ROOT, '.github/workflows')).map((f) => `.github/workflows/${f}`)];
    for (const f of files) expect(read(f), f).not.toMatch(/PYTHON_BIN|ESBUILD_BINARY_PATH|MINIFLARE_WORKERD_PATH|[A-Za-z]:[\\/](?!\/)|\\Users\\|AppData/);
  });
  it('見本の投稿が、本番の検閲を満点で通る', () => {
    expect(lintContent(sample('saving'), free, null, false)).toEqual([]);
  });
});

describe('提携案件（Secret）', () => {
  it('offers だけの Secret は公開側のネタに足され、見た目の設定は公開側が使われる', async () => {
    const b = await loadOffers({ OFFERS_JSON: JSON.stringify({ offers: [ad] }) });
    expect(b.offers).toHaveLength(prod.offers.length + 1);
    expect(b.categories).toEqual(prod.categories);
  });
  it('JSONが壊れていても、中身をエラー文に出さない', async () => {
    const e = await loadOffers({ OFFERS_JSON: '{"offers": [secret-url' }).catch((x: Error) => x.message);
    expect(e).toContain('OFFERS_JSON');
    expect(e).not.toContain('secret-url');
  });
  it('リンクのない収益案件と、番号のない提携案件は受け付けない', () => {
    const { affiliateUrl: _, ...noUrl } = ad;
    expect(OfferSchema.safeParse({ ...noUrl, purpose: 'revenue' }).success).toBe(false);
    expect(OfferSchema.safeParse({ ...ad, profileLinkId: '' }).success).toBe(false);
  });
});

describe('集客7：収益3', () => {
  const run = (history: HistoryEntry[], n: number): Purpose[] => {
    const out: Purpose[] = [];
    for (let i = 0; i < n; i++) {
      const p = nextPurpose(history);
      out.push(p);
      history.push(entry(1000 + i, { purpose: p }));
    }
    return out;
  };
  const revenue = (p: Purpose[]) => p.filter((x) => x === 'revenue').length;

  it('最初の10本でも、続けた200本でも3割になり、収益系は続かない', () => {
    const p = run([], 200);
    expect(revenue(p.slice(0, 10))).toBe(3);
    expect(revenue(p)).toBe(60);
    expect(p.join(' ')).not.toContain('revenue revenue');
  });
  it('提携前に集客だけが続いていても、案件を足した後にまとめて収益系が並ばない', () => {
    const p = run(Array.from({ length: 30 }, (_, i) => entry(i, { purpose: 'reach' })), 100);
    expect(p.join(' ')).not.toContain('revenue revenue');
    expect(revenue(p)).toBeGreaterThanOrEqual(28);
    expect(revenue(p)).toBeLessThanOrEqual(32);
  });
  it('却下した下書きは数えない。片方しか登録がなければ、あるもので続ける', () => {
    const h = [0, 1, 2].map((i) => entry(i, { purpose: 'reach' }));
    expect(nextPurpose(h)).toBe('revenue');
    expect(nextPurpose([...h, entry(3, { purpose: 'revenue', status: 'rejected' })])).toBe('revenue');
    expect(planMix([free], h)).toEqual({ purpose: 'reach', pool: [free] });
    expect(planMix([ad], [])).toEqual({ purpose: 'reach', pool: [ad] });
    expect(planMix([free, ad], h)).toEqual({ purpose: 'revenue', pool: [ad] });
  });
  it('役割に合うネタだけがAIに渡り、役割の指示もプロンプトに入る', async () => {
    const s = await serve((c, res) => {
      const id = c.body.toString().includes('# この投稿の役割\\n収益') ? 'ad' : 'subsc-audit';
      const candidates = ['会議後の残業をなくす', '解約する場所を先に知る', '月額を年額に直す'].map((angle) => ({ offerId: id, trendId: '', angle, pain: 'p' }));
      reply(res, 200, { candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify({ candidates }) }] } }] });
    });
    const cfg = testConfig({ GEMINI_API_KEY: 'k', GEMINI_BASE_URL: s.url });
    const pick = (history: HistoryEntry[]) => selectTopic(new Gemini(cfg), cfg, { offers: [free, ad], trends: [], history, metrics: { posts: {} } });
    expect(await pick([])).toMatchObject({ purpose: 'reach', offer: { id: 'subsc-audit' } });
    expect(await pick([0, 1, 2].map((i) => entry(i, { purpose: 'reach' })))).toMatchObject({ purpose: 'revenue', offer: { id: 'ad' } });
    expect(s.calls[0]!.body.toString()).not.toContain(ad.name);
    expect(s.calls[1]!.body.toString()).not.toContain('px.a8.net');
  });
});

describe('広告表示', () => {
  const c = sample('saving');
  const cat = prod.categories.saving!;
  const cfg = testConfig({ COMMENT_DM: 'true' });

  it('提携リンクがある案件には、すべての場所でPR表記が付く', () => {
    expect(isAd(ad)).toBe(true);
    expect(instagramCaption(cfg, c, ad)).toMatch(/^【PR】[\s\S]*アフィリエイト広告を含みます[\s\S]*#PR /);
    expect(youtubeMeta(c, ad).title).toContain('#PR');
    expect(youtubeMeta(c, ad).description).toMatch(/^【PR】/);
    // 指定を忘れたときも、付く側に倒れる
    for (const html of [...carouselPages(c.carousel, { cat, brand: '', profileLinkId: '01' }), scenePage(c.video.scenes[0]!.visual, cat), headerPage(cat)]) expect(html).toContain('class="pr"');
  });
  it('広告リンクのないネタには、PR表記もリンク誘導も付かない。確認した時期は書く', () => {
    expect(instagramCta(cfg, free)).toEqual({ kind: 'save' });
    const y = youtubeMeta(c, free);
    for (const t of [instagramCaption(cfg, c, free), tiktokCaption(c, undefined, false), y.title, y.description]) expect(t).not.toMatch(/PR|アフィリエイト|プロフィール|undefined/);
    expect(instagramCaption(cfg, c, free)).toContain('2026年12月に公式ページで確認');
    for (const html of [...carouselPages(c.carousel, { cat, brand: '', profileLinkId: '', ad: false }), headerPage(cat, false)]) expect(html).not.toContain('class="pr"');
  });
  it('YouTube への有料プロモーションの申告も、広告の有無と一致する', async () => {
    const s = await serve((r, res) => (r.path === '/token' ? reply(res, 200, { access_token: 'a' }) : r.path.startsWith('/upload/') ? void res.writeHead(200, { location: `${s.url}/session` }).end() : reply(res, 200, { id: 'v' })));
    const yt = new YouTube(testConfig({ YT_CLIENT_ID: 'a', YT_CLIENT_SECRET: 'b', YT_REFRESH_TOKEN: 'c', YT_API_BASE: s.url, YT_OAUTH_BASE: s.url }));
    const up = { video: new Uint8Array(4), title: 't', description: 'd', tags: [], categoryId: '26' };
    for (const o of [{}, { paid: true }, { paid: false }]) await yt.upload({ ...up, ...o });
    expect(s.calls.filter((r) => r.path.startsWith('/upload/')).map((r) => r.json.paidProductPlacementDetails.hasPaidProductPlacement)).toEqual([true, true, false]);
  });
});

describe('デメリットの必須化', () => {
  const codes = (c = sample('saving')) => lintContent(c, free, null, false).map((i) => `${i.code}:${i.where}`);
  it('カルーセルと動画のどちらかに欠けると不合格にする', () => {
    const a = sample('saving');
    a.carousel.slides = a.carousel.slides.filter((s) => s.heading !== 'やめる前の注意');
    expect(codes(a)).toContain('no_demerit:カルーセル');
    const b = sample('saving');
    for (const s of b.video.scenes.slice(9, 11)) Object.assign(s, b.video.scenes[4]);
    expect(codes(b)).toContain('no_demerit:動画');
  });
  it('「注意も必要です」のようなぼかした書き方は、デメリットとして数えない', () => {
    const a = sample('saving');
    a.carousel.slides = a.carousel.slides.map((s) => (s.heading === 'やめる前の注意' ? { ...s, items: ['注意も必要です', 'よく考えて決める'] } : s));
    expect(codes(a)).toContain('no_demerit:カルーセル');
  });
});

describe('朝と夜の投稿枠', () => {
  const at = (jst: string) => new Date(`2026-12-21T${jst}:00+09:00`);
  it('枠の時刻まで待ち、過ぎた後と、早すぎる手動実行では待たない', () => {
    expect(msUntilSlot('morning', at('07:00'))).toBe(30 * 60_000);
    expect(msUntilSlot('evening', at('18:55'))).toBe(35 * 60_000);
    for (const t of ['07:30', '08:10', '03:00', '23:50']) expect(msUntilSlot('morning', at(t))).toBe(0);
  });
  it('枠ごとに投稿先を絞り、使わない投稿先しかない枠は何もしない', () => {
    const c = (o: Record<string, string>) => forSlot(testConfig(o))?.CHANNELS;
    expect(c({ SLOT: 'morning' })).toEqual(['instagram_carousel']);
    expect(c({ SLOT: 'evening' })).toEqual(['instagram_reel', 'youtube_short']);
    expect(c({ SLOT: 'morning', CHANNELS: 'youtube_short' })).toBeUndefined();
    expect(c({ CHANNELS: 'youtube_short' })).toEqual(['youtube_short']);
  });
  it('ワークフローの cron と枠の対応が一致している', () => {
    const y = read('.github/workflows/autopilot.yml');
    const crons = [...y.matchAll(/- cron: '([^']+)'/g)].map((m) => m[1]!);
    expect(crons).toHaveLength(2);
    for (const [i, slot] of (['morning', 'evening'] as const).entries()) {
      expect(y).toContain(`github.event.schedule == '${crons[i]}' && '${slot}'`);
      const [min, hour] = crons[i]!.split(' ').map(Number);
      expect(msUntilSlot(slot, new Date(Date.UTC(2026, 11, 21, hour, min)))).toBe(43 * 60_000);
    }
  });
  it('承認した下書きは、作った枠の投稿先にだけ送る', async () => {
    const s = await serve((r, res) => reply(res, 200, r.path.startsWith('/v27.0/') ? { id: 'ig1', status_code: 'FINISHED', permalink: 'https://www.instagram.com/p/1/' } : {}));
    const cfg = testConfig({ DATA_DIR: mkdtempSync(path.join(tmpdir(), 'omni-slot-')), IG_API_BASE: s.url, IG_USER_ID: '9', IG_ACCESS_TOKEN: 't', DISCORD_WEBHOOK_URL: `${s.url}/hook` });
    const store = new Store(cfg);
    const createdAt = new Date().toISOString();
    await store.saveDraft({ id: 'd1', createdAt, offerId: free.id, content: sample('saving'), media: { baseUrl: 'https://p/d1', carousel: ['https://p/1.jpg', 'https://p/2.jpg'], video: 'https://p/v.mp4', cover: 'https://p/c.jpg', durationSec: 35 } });
    await store.upsertHistory(entry(0, { id: 'd1', createdAt, offerId: free.id, status: 'pending', targets: ['instagram_carousel'], slot: 'morning' }));
    const r = await publishDraft(cfg, store, prod, 'd1');
    expect([r.status, Object.keys(r.channels)]).toEqual(['published', ['instagram_carousel']]);
    expect(s.calls.map((c) => c.body.toString()).join()).not.toContain('REELS');
    await store.upsertHistory(entry(0, { id: 'd1', createdAt, offerId: free.id, status: 'pending', targets: ['tiktok_notice'] }));
    await expect(publishDraft({ ...cfg, CHANNELS: ['instagram_reel'] }, store, prod, 'd1')).rejects.toThrow(/投稿先がありません/);
  });
});
