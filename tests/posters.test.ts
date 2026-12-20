import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ApiError } from '../src/lib/errors.ts';
import { redact } from '../src/lib/log.ts';
import { Store } from '../src/lib/state.ts';
import { Discord } from '../src/posters/discord.ts';
import { Instagram, graphBase, classifyGraph } from '../src/posters/instagram.ts';
import { assertNotKilled, trip } from '../src/posters/killswitch.ts';
import { YouTube, classifyYouTube } from '../src/posters/youtube.ts';
import { publishDraft } from '../src/publish.ts';
import type { HistoryEntry } from '../src/types.ts';
import { book, mockServer, offerOf, reply, sample, testConfig, type Handler } from './helpers.ts';

const closers: (() => Promise<void>)[] = [];
afterEach(async () => { await Promise.all(closers.splice(0).map((c) => c())); });
const serve = async (h: Handler) => { const s = await mockServer(h); closers.push(s.close); return s; };
const tmp = () => mkdtempSync(path.join(tmpdir(), 'omni-test-'));

/** Instagram Graph API の最小限の模倣 */
const graph = (over?: Handler): Handler => {
  let n = 0;
  const polled = new Map<string, number>();
  return (c, res) => {
    if (over) { over(c, res); if (res.writableEnded) return; }
    if (c.path.endsWith('/media')) return reply(res, 200, { id: `c${++n}` });
    if (c.path.endsWith('/media_publish')) return reply(res, 200, { id: 'm1' });
    if (c.query.get('fields')?.includes('status_code')) {
      const k = polled.get(c.path) ?? 0;
      polled.set(c.path, k + 1);
      return reply(res, 200, { status_code: k === 0 ? 'IN_PROGRESS' : 'FINISHED' });
    }
    return reply(res, 200, { permalink: 'https://www.instagram.com/p/x/' });
  };
};

describe('エラー分類', () => {
  it('Graph API はHTTP 400でも本文のコードで見分ける', () => {
    const b = (code: number, error_subcode?: number) => JSON.stringify({ error: { code, error_subcode } });
    expect(classifyGraph(400, b(190))).toBe('auth');
    expect(classifyGraph(400, b(4))).toBe('rate');
    expect(classifyGraph(403, b(9, 2207042))).toBe('rate');
    expect(classifyGraph(400, b(368))).toBe('forbidden');
    expect(classifyGraph(500, b(2))).toBe('transient');
    expect(classifyGraph(400, b(100))).toBe('other');
    expect(classifyYouTube(403, 'quotaExceeded')).toBe('rate');
    expect(classifyYouTube(400, '{"error":"invalid_grant"}')).toBe('auth');
  });
});

describe('Instagram', () => {
  it('カルーセル: 子コンテナ→完了待ち→親→公開の順に呼ぶ', async () => {
    const s = await serve(graph());
    const ig = new Instagram(testConfig({ IG_API_BASE: s.url, IG_USER_ID: '99', IG_ACCESS_TOKEN: 'tok' }));
    expect(await ig.postCarousel(['https://p/1.jpg', 'https://p/2.jpg'], 'cap')).toEqual({ id: 'm1', url: 'https://www.instagram.com/p/x/' });
    const posts = s.calls.filter((c) => c.method === 'POST');
    expect(posts.map((c) => c.json)).toEqual([
      { image_url: 'https://p/1.jpg', is_carousel_item: true },
      { image_url: 'https://p/2.jpg', is_carousel_item: true },
      { media_type: 'CAROUSEL', children: 'c1,c2', caption: 'cap' },
      { creation_id: 'c3' },
    ]);
    expect(posts[0]!.path).toBe('/v27.0/99/media');
    expect(s.calls.every((c) => c.headers.authorization === 'Bearer tok' && !c.query.has('access_token'))).toBe(true);
  });
  it('リール: カバー画像とAIラベルを付ける', async () => {
    const s = await serve(graph());
    await new Instagram(testConfig({ IG_API_BASE: s.url, IG_USER_ID: '99', IG_ACCESS_TOKEN: 'tok' })).postReel('https://p/v.mp4', 'https://p/c.jpg', 'cap');
    expect(s.calls[0]!.json).toMatchObject({ media_type: 'REELS', cover_url: 'https://p/c.jpg', is_ai_generated: true });
  });
});

describe('YouTube', () => {
  it('途中で切れたら続きから送り、二重にアップロードしない', async () => {
    let puts = 0;
    const s = await serve((c, res) => {
      if (c.path === '/token') return reply(res, 200, { access_token: 'at' });
      if (c.method === 'POST') return void res.writeHead(200, { location: `${s.url}/session` }).end();
      if (c.headers['content-range'] === 'bytes */10') return void res.writeHead(308, { range: 'bytes=0-3' }).end();
      if (puts++ === 0) return void res.writeHead(503).end();
      reply(res, 200, { id: 'vid' });
    });
    const yt = new YouTube(testConfig({ YT_API_BASE: s.url, YT_OAUTH_BASE: s.url, YT_CLIENT_ID: 'a', YT_CLIENT_SECRET: 'b', YT_REFRESH_TOKEN: 'c' }));
    const r = await yt.upload({ video: new Uint8Array(10), title: 't #Shorts', description: 'd', tags: [], categoryId: '28' });
    expect(r.url).toBe('https://www.youtube.com/shorts/vid');
    const last = s.calls.at(-1)!;
    expect(last.headers['content-range']).toBe('bytes 4-9/10');
    expect(last.body).toHaveLength(6);
    expect(s.calls.filter((c) => c.method === 'POST' && c.path.includes('/upload/'))).toHaveLength(1);
    expect(s.calls.find((c) => c.path.includes('/upload/'))!.json).toMatchObject({ status: { privacyStatus: 'public' }, paidProductPlacementDetails: { hasPaidProductPlacement: true } });
  });
});

describe('Kill Switch', () => {
  it('認証エラーは手動解除まで、レート制限は24時間で復帰する', async () => {
    const cfg = testConfig({ DATA_DIR: tmp() });
    const store = new Store(cfg);
    await assertNotKilled(store);
    await trip(store, new Discord(cfg), new ApiError('Instagram', 400, 'auth', 'expired'));
    await expect(assertNotKilled(store, new Date(Date.now() + 90 * 86_400_000))).rejects.toThrow(/作動中/);
    await trip(store, new Discord(cfg), new ApiError('YouTube', 403, 'rate', 'quota'));
    await expect(assertNotKilled(store)).rejects.toThrow(/自動復帰/);
    await assertNotKilled(store, new Date(Date.now() + 25 * 3_600_000));
    expect((await store.kill()).active).toBe(false);
  });
  it('秘密値をログに出さない', () => {
    const env = { IG_ACCESS_TOKEN: 'IGsecret123', DISCORD_WEBHOOK_URL: 'https://discord.com/api/webhooks/1/abc' };
    expect(redact('x IGsecret123 https://discord.com/api/webhooks/1/abc ?access_token=zzz&a=1', env)).not.toMatch(/IGsecret|webhooks\/1|zzz/);
  });
});

describe('投稿の制御', () => {
  const setup = async (handler: Handler, channels: HistoryEntry['channels'] = {}, names = 'instagram_carousel,instagram_reel,tiktok_notice') => {
    const s = await serve((c, res) => (c.path === '/hook' ? reply(res, 200, {}) : handler(c, res)));
    const cfg = testConfig({ DATA_DIR: tmp(), CHANNELS: names, IG_API_BASE: s.url, IG_USER_ID: '9', IG_ACCESS_TOKEN: 't', DISCORD_WEBHOOK_URL: `${s.url}/hook` });
    const store = new Store(cfg);
    const offer = offerOf('ai-minutes-sample', { status: 'active' });
    const createdAt = new Date().toISOString();
    await store.saveDraft({ id: 'd1', createdAt, offerId: offer.id, content: sample('ai'), media: { baseUrl: 'https://p/media/d1', carousel: ['https://p/1.jpg', 'https://p/2.jpg'], video: 'https://p/v.mp4', cover: 'https://p/c.jpg', durationSec: 35 } });
    await store.upsertHistory({ id: 'd1', createdAt, offerId: offer.id, category: 'ai', angle: 'a', hook: 'h', hookType: 'loss', trendTitle: null, trendUrl: null, score: 90, status: 'pending', channels });
    return { s, store, run: () => publishDraft(cfg, store, { ...book, offers: [offer] }, 'd1'), published: () => s.calls.filter((c) => c.path.endsWith('/media_publish')).length };
  };

  it('再実行しても投稿済みのチャンネルには送らない', async () => {
    const t = await setup(graph());
    expect((await t.run()).status).toBe('published');
    await t.run();
    expect(t.published()).toBe(2);
  });
  it('トークン失効なら、残りのチャンネルに送らず即停止する', async () => {
    const t = await setup((_, res) => reply(res, 400, { error: { code: 190, message: 'expired' } }));
    await expect(t.run()).rejects.toMatchObject({ kind: 'auth' });
    expect(t.s.calls).toHaveLength(1);
    const [h] = await t.store.history();
    expect(h!.channels.instagram_carousel!.status).toBe('failed');
    expect(h!.channels.instagram_reel).toBeUndefined();
  });
  it('送信中のまま残ったチャンネルは自動再送しない', async () => {
    const t = await setup(graph(), { instagram_carousel: { status: 'sending', at: '' } }, 'instagram_carousel');
    expect((await t.run()).status).toBe('partial');
    await t.run();
    expect(t.published()).toBe(0);
  });
  it('公開リクエストの応答が途切れたら、再実行でも二重投稿しない', async () => {
    const t = await setup(graph((c, res) => { if (c.path.endsWith('/media_publish')) res.writeHead(502).end(); }), {}, 'instagram_carousel');
    expect((await t.run()).channels.instagram_carousel).toMatchObject({ status: 'failed', ambiguous: true });
    await t.run();
    expect(t.published()).toBe(1);
  });
  it('却下済みの下書きは投稿できない', async () => {
    const t = await setup(graph());
    const [h] = await t.store.history();
    await t.store.upsertHistory({ ...h!, status: 'rejected' });
    await expect(t.run()).rejects.toThrow(/rejected/);
  });
});

describe('Instagram の2つのログイン方式', () => {
  it('接続先はトークンの種類で決まり、明示した値があればそちらを使う', () => {
    const base = (o: Record<string, string>) => graphBase(testConfig(o));
    expect(base({ IG_ACCESS_TOKEN: 'IGAAx' })).toBe('https://graph.instagram.com');
    expect(base({ IG_ACCESS_TOKEN: 'EAAx' })).toBe('https://graph.facebook.com');
    expect(base({ IG_ACCESS_TOKEN: 'EAAx', IG_API_BASE: 'http://localhost:1' })).toBe('http://localhost:1');
  });
  it('どちらの方式でも、投稿できるアカウントを取得できる', async () => {
    const s = await mockServer((r, res) => reply(res, 200, r.path.includes('assigned_instagram_accounts') ? { data: [{ id: '7', username: 'u' }] } : { user_id: 8, username: 'u' }));
    const get = (token: string) => new Instagram(testConfig({ IG_API_BASE: s.url, IG_ACCESS_TOKEN: token })).accounts();
    expect(await get('EAAx')).toEqual([{ id: '7', username: 'u' }]);
    expect(await get('IGAAx')).toEqual([{ id: '8', username: 'u' }]);
    await s.close();
  });
});
