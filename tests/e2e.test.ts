/**
 * 実際の edge-tts・Playwright・FFmpeg・git を使い、外部APIだけを模倣した通しテスト。
 * 実行: 環境変数 E2E=1 を付けて npm test
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { loadOffers } from '../src/collectors/offers.ts';
import { Store } from '../src/lib/state.ts';
import { planCuts } from '../src/media/cuts.ts';
import { pruneMedia } from '../src/media/host.ts';
import { PROVIDERS, Tts, buildTimeline } from '../src/media/tts.ts';
import { PROGRESS } from '../src/media/video.ts';
import { runPipeline } from '../src/pipeline.ts';
import { publishDraft } from '../src/publish.ts';
import { book, mockServer, offerOf, reply, sample, testConfig } from './helpers.ts';

it.runIf(process.env.E2E)('生成 → gh-pages公開 → 承認待ち → 全チャンネル投稿 → 片付け', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'omni-e2e-'));
  const remote = path.join(dir, 'remote.git');
  execFileSync('git', ['init', '-q', '--bare', remote]);
  const git = (...a: string[]) => execFileSync('git', ['-C', remote, ...a], { maxBuffer: 1e8, stdio: ['ignore', 'pipe', 'ignore'] });
  const content = sample('ai');
  let uploaded = 0;

  const api = await mockServer((c, res) => {
    if (c.path.startsWith('/pages/')) {
      try {
        const data = git('show', `gh-pages:${c.path.slice(7)}`);
        return void res.writeHead(200, { 'content-length': data.length }).end(c.method === 'HEAD' ? undefined : data);
      } catch {
        return void res.writeHead(404).end();
      }
    }
    if (c.path.includes(':generateContent')) {
      const props = c.json.generationConfig.responseJsonSchema.properties;
      const out = 'candidates' in props
        ? { candidates: ['会議後の残業をなくす', '聞き逃しを検索で探す', '録音の同意の取り方'].map((angle) => ({ offerId: 'e2e-offer', trendId: '', angle, pain: 'p' })) }
        : 'hooks' in props
          ? { hooks: ['loss', 'contrarian', 'number', 'experience', 'breaking'].map((type, i) => ({ type, text: ['その議事録、まだ手で書いてる？', '絶対に損する会議のやり方', '会議メモは月9,999円損', '私が使ってみた議事録ツール', '必見の革新的な議事録'][i], stopPower: 5 + i, specificity: 5 })) }
          : 'issues' in props ? { issues: [] } : content;
      return reply(res, 200, { candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify(out) }] } }] });
    }
    if (c.path === '/token') return reply(res, 200, { access_token: 'at' });
    if (c.path.startsWith('/upload/')) return void res.writeHead(200, { location: `${api.url}/session` }).end();
    if (c.path === '/session') { uploaded = c.body.length; return reply(res, 200, { id: 'yt1' }); }
    if (c.path.endsWith('/media') || c.path.endsWith('/media_publish')) return reply(res, 200, { id: 'ig1' });
    if (c.path.startsWith('/v27.0/')) return reply(res, 200, { status_code: 'FINISHED', permalink: 'https://www.instagram.com/p/1/' });
    return reply(res, 200, {}); // Discord
  });

  const offer = offerOf('ai-minutes-sample', { id: 'e2e-offer', previewUrl: 'https://127.0.0.1:1/', status: 'active', affiliateUrl: 'https://px.a8.net/x', factsCheckedAt: new Date().toISOString().slice(0, 10) });
  const cfg = testConfig({
    MODE: 'approval', DATA_DIR: path.join(dir, 'data'), OUT_DIR: path.join(dir, 'out'), PAGES_REMOTE_URL: remote, PAGES_BASE_URL: `${api.url}/pages`,
    OFFERS_JSON: JSON.stringify({ categories: book.categories, offers: [offer] }),
    GEMINI_API_KEY: 'k', GEMINI_BASE_URL: api.url, DISCORD_WEBHOOK_URL: `${api.url}/hook`,
    IG_USER_ID: '9', IG_ACCESS_TOKEN: 't', IG_API_BASE: api.url,
    YT_CLIENT_ID: 'a', YT_CLIENT_SECRET: 'b', YT_REFRESH_TOKEN: 'c', YT_API_BASE: api.url, YT_OAUTH_BASE: api.url,
    ...(process.env.PYTHON_BIN ? { PYTHON_BIN: process.env.PYTHON_BIN } : {}),
  });
  const store = new Store(cfg);

  const r = await runPipeline(cfg, store, { dry: false });
  // NG表現・根拠のない数値・偽の体験談を含む4案は、自己採点が高くても落ちる
  expect(r.entry).toMatchObject({ status: 'pending', hookType: 'loss', score: 100 });
  expect(r.media.probe).toMatchObject({ width: 1080, height: 1920, videoCodec: 'h264', audioCodec: 'aac' });
  // 実画面を撮影できなくても止まらず、従来の枚数で作る
  expect(r.media.carousel).toHaveLength(6);
  // 最後のシーンまで、3秒以上同じ画面が続かない
  for (const c of r.media.cuts) expect((c.endFrame - c.startFrame) / 30).toBeLessThanOrEqual(2.8);
  for (const at of [0.1, 0.5, 0.9]) expect(Math.abs(progressAt(r.media.video, r.media.probe.durationSec * at) - at)).toBeLessThan(0.015);
  expect(r.entry?.structure?.slides[0]).toMatch(/^compare: /);
  expect(api.calls.some((c) => c.path.startsWith('/v27.0/'))).toBe(false);
  const preview = api.calls.find((c) => c.path === '/hook')!.body.toString('latin1');
  expect(preview.match(/filename="slide_\d\.jpg"/g)).toHaveLength(6);

  const entry = await publishDraft(cfg, store, await loadOffers(cfg), r.id);
  expect(Object.values(entry.channels).map((c) => c.status)).toEqual(['done', 'done', 'done', 'done']);
  expect(uploaded).toBe(readFileSync(r.media.video).length);

  // gh-pages は何度更新しても1コミットのままで、不要なメディアは消える
  await pruneMedia(cfg, []);
  expect(git('rev-list', '--count', 'gh-pages').toString().trim()).toBe('1');
  expect(git('ls-tree', '-r', '--name-only', 'gh-pages').toString()).not.toContain('media/');
  expect(git('ls-tree', '-r', '--name-only', 'gh-pages').toString()).toContain('privacy.html');
  await api.close();
}, 180_000);

/** 動画の1コマから進行バーの塗られた割合を読む */
function progressAt(file: string, sec: number): number {
  const { x, y, width } = PROGRESS;
  const row = execFileSync('ffmpeg', ['-v', 'error', '-ss', sec.toFixed(3), '-i', file, '-frames:v', '1', '-vf', `format=rgb24,crop=${width}:1:${x}:${y + 5}`, '-f', 'rawvideo', '-']);
  let filled = 0;
  for (let i = 0; i < row.length; i += 3) if (row[i + 1]! > 180 && row[i]! < 150) filled++;
  return filled / width;
}

describe.runIf(process.env.E2E)('音声の予備系統（実際の音声合成）', () => {
  it('edge が両方だめでも、通信不要の Open JTalk で続きを作れる', async () => {
    const cfg = testConfig({ ...(process.env.PYTHON_BIN ? { PYTHON_BIN: process.env.PYTHON_BIN } : {}) });
    const broken = async () => { throw new Error('使えません'); };
    const spies = ['edge', 'edge-alt'].map((n) => vi.spyOn(PROVIDERS[n]!, 'synthesize').mockImplementation(broken));
    const tts = new Tts(cfg);
    const texts = sample('ai').video.scenes.map((s) => s.lines.map((l) => l.text));
    const raw = await tts.synthesize(texts, { voice: 'ja-JP-KeitaNeural', ratePercent: 18, outDir: mkdtempSync(path.join(tmpdir(), 'omni-jt-')) });
    spies.forEach((s) => s.mockRestore());
    expect(tts.active).toBe('openjtalk');
    const n = buildTimeline(raw);
    // 誘導の1文（約3秒）を足しても30〜45秒に収まる話速であること
    expect(n.durationSec).toBeGreaterThan(27);
    expect(n.durationSec).toBeLessThan(42);
    expect(planCuts(n).every((c) => c.endFrame - c.startFrame <= 84)).toBe(true);
  }, 60_000);
});
