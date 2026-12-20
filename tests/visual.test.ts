import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { renderShots, withBrowser } from '../src/media/browser.ts';
import { carouselPages, onAccent, scenePage, telopPage } from '../src/media/templates.ts';
import { buildTimeline } from '../src/media/tts.ts';
import type { Slide } from '../src/types.ts';
import { book, sample } from './helpers.ts';

const cat = book.categories.ai!;
const dir = mkdtempSync(path.join(tmpdir(), 'omni-visual-'));
const feed = (html: string, name: string) => ({ html, file: path.join(dir, name), width: 1080, height: 1350 });

it('はみ出す文字は縮小して収め、収まらないものは不合格にする', async () => {
  const long: Slide = { layout: 'compare', heading: '比較表の見出しがかなり長い場合でも収まるか', compare: { leftLabel: '手書きのメモ', rightLabel: 'AI議事録ツール', rows: Array.from({ length: 4 }, () => ({ label: '作業の時間', left: '会議後に手で清書', right: '録音から自動で要約' })) } };
  const short = scenePage(long, cat);
  const impossible = telopPage({ text: 'あ'.repeat(900), emphasis: [] }, cat);
  await withBrowser(async (b) => {
    const [normal] = await renderShots(b, [feed(carouselPages(sample('ai').carousel, { cat, brand: 'brand', profileLinkId: '01' })[1]!, 'a.jpg')]);
    expect(normal!.fontScale).toBe(1.15);
    const [shrunk] = await renderShots(b, [{ html: short, file: path.join(dir, 'b.png'), width: 1080, height: 1920 }]);
    expect(shrunk!.fontScale).toBeLessThan(1.15);
    await expect(renderShots(b, [{ html: impossible, file: path.join(dir, 'c.png'), width: 1080, height: 400 }])).rejects.toThrow(/Visual QA 不合格/);
  });
  // Instagram 用は本物のJPEGであること
  expect(readFileSync(path.join(dir, 'a.jpg')).subarray(0, 3).toString('hex')).toBe('ffd8ff');
});

it('台本の文字はHTMLとして解釈されない', () => {
  const html = telopPage({ text: '<img src=x onerror=alert(1)>', emphasis: [] }, cat);
  expect(html).not.toContain('<img');
});

it('アクセント色の上の文字色を明るさで選ぶ', () => {
  expect(onAccent('#1F6F5C')).toBe('#ffffff');
  expect(onAccent('#5BE7C4')).toBe('#0d1015');
});

it('時間割は隙間も重なりもなくつながる', () => {
  const l = (start: number, end: number) => ({ file: 'x', start, end });
  const n = buildTimeline([[l(0.1, 2.013), l(0.09, 1.7)], [l(0.1, 3)]]);
  const lines = n.scenes.flatMap((s) => s.lines);
  lines.slice(1).forEach((x, i) => expect(x.startFrame).toBe(lines[i]!.endFrame));
  expect(n.totalFrames).toBe(lines.at(-1)!.endFrame);
});
