import { mkdtempSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Browser } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium } from 'playwright';
import { ROOT } from '../src/config.ts';
import { scenesWithScreenshot, withScreenshot } from '../src/media/build.ts';
import { renderShots } from '../src/media/browser.ts';
import { capturePage } from '../src/media/capture.ts';
import { carouselPages, scenePage } from '../src/media/templates.ts';
import type { ScreenshotVisual } from '../src/types.ts';
import { book, mockServer, sample } from './helpers.ts';

const dir = mkdtempSync(path.join(tmpdir(), 'omni-cap-'));
const demo = readFileSync(path.join(ROOT, 'config/preview/site/ai.html'), 'utf8');
let browser: Browser;
let site: Awaited<ReturnType<typeof mockServer>>;
beforeAll(async () => {
  browser = await chromium.launch();
  site = await mockServer((c, res) => {
    const html = (status: number, body: string) => void res.writeHead(status, { 'content-type': 'text/html; charset=utf-8' }).end(body);
    if (c.path === '/demo') return html(200, demo);
    if (c.path === '/clean') return html(200, demo.replace(/<div class="cookie-banner">[\s\S]*<\/body>/, '</body>'));
    if (c.path === '/blocked') return html(403, 'Access Denied');
    if (c.path === '/challenge') return html(200, `<title>Just a moment...</title>${'確認しています。'.repeat(10)}`);
    if (c.path === '/blank') return html(200, '<body></body>');
    /* /hang は応答しない */
  });
});
afterAll(async () => {
  await browser.close();
  await site.close();
});
const shoot = (p: string, timeout?: number) => capturePage(browser, `${site.url}${p}`, path.join(dir, `${p.slice(1)}.jpg`), timeout);
const pixels = (f: string) => execFileSync('ffmpeg', ['-v', 'error', '-i', f, '-f', 'rawvideo', '-pix_fmt', 'gray', '-'], { maxBuffer: 1e8 });

describe('実画面の撮影', () => {
  it('Cookieバナーとポップアップを除いた画面は、それらが最初からないページと同じに写る', async () => {
    const c = await shoot('/demo');
    expect(c).toMatchObject({ host: '127.0.0.1' });
    expect(c!.date).toMatch(/^\d{4}年\d+月\d+日$/);
    await shoot('/clean');
    const [a, b] = ['demo', 'clean'].map((n) => pixels(path.join(dir, `${n}.jpg`)));
    expect(a!.length).toBe(1280 * 1120);
    let diff = 0;
    for (let i = 0; i < a!.length; i++) if (Math.abs(a![i]! - b![i]!) > 12) diff++;
    expect(diff / a!.length).toBeLessThan(0.001);
  });
  it.each(['/blocked', '/challenge', '/blank'])('%s は例外を投げずに null を返す', async (p) => {
    expect(await shoot(p)).toBeNull();
  });
  it('応答しないページは時間切れで null を返す', async () => {
    const t = Date.now();
    expect(await shoot('/hang', 800)).toBeNull();
    expect(Date.now() - t).toBeLessThan(4000);
    expect(await capturePage(browser, 'http://127.0.0.1:1/', path.join(dir, 'x.jpg'), 3000)).toBeNull();
  });
});

describe('スライドへの合成', () => {
  const shot: ScreenshotVisual = { layout: 'screenshot', heading: '実際の公式ページ', host: 'example.jp', date: '2026年12月20日' };
  it('カルーセルは3枚目、動画は3シーン目に入り、台本は変わらない。撮影できなければ元のまま', () => {
    const c = sample('ai');
    const { cover, slides } = c.carousel;
    expect(withScreenshot(slides, shot).map((s) => s.layout)).toEqual(['compare', 'screenshot', 'steps', 'number', 'bullets']);
    expect(withScreenshot(slides, null)).toBe(slides);
    const scenes = scenesWithScreenshot(c.video.scenes, shot);
    expect(scenes.map((s) => s.visual.layout).indexOf('screenshot')).toBe(2);
    expect(scenes.map((s) => s.lines)).toEqual(c.video.scenes.map((s) => s.lines));
    expect(scenesWithScreenshot(c.video.scenes, null)).toBe(c.video.scenes);
    const pages = carouselPages({ cover, slides: withScreenshot(slides, shot) }, { cat: book.categories.ai!, brand: '', profileLinkId: '01' });
    expect(pages).toHaveLength(7);
    expect(pages[2]).toContain('/asset/capture.jpg');
  });
  it('枠つきの画面が、画像と動画の両方でVisual QAを通る', async () => {
    await shoot('/clean');
    const assets = { 'capture.jpg': path.join(dir, 'clean.jpg') };
    const cat = book.categories.gadget!;
    const pages = carouselPages({ cover: sample('gadget').carousel.cover, slides: [shot] }, { cat, brand: '', profileLinkId: '02' });
    const qa = await renderShots(browser, [
      { html: pages[1]!, file: path.join(dir, 'f.jpg'), width: 1080, height: 1350, assets },
      { html: scenePage(shot, cat, { header: false }), file: path.join(dir, 's.png'), width: 1080, height: 1920, assets },
    ]);
    for (const q of qa) expect(q.fontScale).toBeGreaterThan(0.8);
    await expect(renderShots(browser, [{ html: pages[1]!, file: path.join(dir, 'g.jpg'), width: 1080, height: 1350 }])).rejects.toThrow();
  });
});
