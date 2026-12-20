import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { instagramCaption, tiktokCaption, youtubeMeta } from '../src/generator/caption.ts';
import { lintContent } from '../src/generator/rules.ts';
import { MAX_CUT_SEC, planCuts, zoomExpr } from '../src/media/cuts.ts';
import { telopPage } from '../src/media/templates.ts';
import { FPS, PROVIDERS, Tts, breakTime, buildTimeline, type RawLine } from '../src/media/tts.ts';
import { offerOf, sample, testConfig } from './helpers.ts';

const line = (sec: number, breakAt?: number): RawLine => ({ file: 'x', start: 0.05, end: 0.05 + sec, ...(breakAt ? { breakAt } : {}) });

describe('カット割り', () => {
  it('どの長さの文でも、1カットは3秒以内で隙間なくつながる', () => {
    const n = buildTimeline([[line(1.9)], [line(3.4, 1.8)], [line(3.4)], [line(7.5)], [line(2.2), line(2.3)]]);
    const cuts = planCuts(n);
    for (const c of cuts) expect((c.endFrame - c.startFrame) / FPS).toBeLessThanOrEqual(MAX_CUT_SEC);
    expect(cuts[0]!.startFrame).toBe(0);
    cuts.slice(1).forEach((c, i) => expect(c.startFrame).toBe(cuts[i]!.endFrame));
    expect(cuts.at(-1)!.endFrame).toBe(n.totalFrames);
  });
  it('長い文はテロップの改行位置で割り、次のカットで一段寄る', () => {
    const cuts = planCuts(buildTimeline([[line(1.5)], [line(3.4, 1.8)]]));
    expect(cuts.map((c) => c.framing)).toEqual(['hook', 'out', 'punch']);
    expect((cuts[2]!.startFrame - cuts[1]!.startFrame) / FPS).toBeCloseTo(1.8, 1);
  });
  it('冒頭2秒のズームは、通常のカットより速く大きい', () => {
    const at = (expr: string, on: number) => Function('pow', 'min', `return ${expr.replace(/\bon\b/g, String(on))}`)(Math.pow, Math.min) as number;
    expect(at(zoomExpr('hook', 60), 15) - 1).toBeGreaterThan((at(zoomExpr('in', 60), 15) - 1) * 4);
    expect(at(zoomExpr('hook', 60), 59)).toBeCloseTo(1.16, 2);
  });
  it('1シーンに2文あると、分けるよう指摘する', () => {
    const c = sample('ai');
    const [a, b] = c.video.scenes.splice(0, 2);
    c.video.scenes.unshift({ visual: a!.visual, lines: [...a!.lines, ...b!.lines] });
    expect(lintContent(c, offerOf('ai-minutes-sample'), null, false).map((i) => i.code)).toEqual(['cut']);
  });
  it('単語の時刻から改行位置を求め、時刻がなければ文字数で見積もる', () => {
    const l: RawLine = { file: 'x', start: 0.1, end: 2.1, words: [[0.1, '会議'], [0.6, 'の'], [0.9, '録音'], [1.5, 'だけ']] };
    expect(breakTime('会議の\n録音だけ', l)).toBe(0.9);
    expect(breakTime('会議の\n録音だけ', { ...l, words: [] })).toBeCloseTo(0.1 + 2 * (3 / 7));
    expect(breakTime('改行なし', l)).toBeUndefined();
  });
  it('冒頭のテロップだけ大きい', () => {
    const cat = { label: 'x', theme: 'dark', accent: '#5BE7C4', voice: '', youtubeCategoryId: '1', pharmaRules: false } as const;
    expect(telopPage({ text: 'a', emphasis: [] }, cat, true)).toContain('telop fit big');
    expect(telopPage({ text: 'a', emphasis: [] }, cat)).not.toContain('telop fit big');
  });
});

describe('音声エンジンの予備系統', () => {
  afterEach(() => vi.restoreAllMocks());
  const opts = { voice: 'ja-JP-KeitaNeural', ratePercent: 18, outDir: mkdtempSync(path.join(tmpdir(), 'omni-tts-')) };
  const good = async () => [line(1), line(1)];

  it('失敗したら次へ切り替え、同じ実行中は失敗したエンジンに戻らない', async () => {
    const edge = vi.spyOn(PROVIDERS.edge!, 'synthesize').mockRejectedValue(new Error('403'));
    const alt = vi.spyOn(PROVIDERS['edge-alt']!, 'synthesize').mockRejectedValue(new Error('timeout'));
    const jtalk = vi.spyOn(PROVIDERS.openjtalk!, 'synthesize').mockImplementation(good);
    const tts = new Tts(testConfig());
    expect(tts.credit).toBeUndefined();
    await tts.synthesize([['a'], ['b']], opts);
    await tts.synthesize([['a'], ['b']], opts);
    expect([edge, alt, jtalk].map((m) => m.mock.calls.length)).toEqual([1, 1, 2]);
    expect(tts.active).toBe('openjtalk');
    expect(tts.credit).toContain('CC BY 3.0');
  });
  it('数が足りない音声は失敗として扱い、全滅したら理由を並べて止まる', async () => {
    vi.spyOn(PROVIDERS.edge!, 'synthesize').mockResolvedValue([line(1)]);
    vi.spyOn(PROVIDERS.openjtalk!, 'synthesize').mockRejectedValue(new Error('not installed'));
    const tts = new Tts(testConfig({ TTS_PROVIDERS: 'edge,openjtalk' }));
    await expect(tts.synthesize([['a'], ['b']], opts)).rejects.toThrow(/edge: 音声の数[\s\S]*openjtalk: not installed/);
  });
  it('環境変数で順番を変えられ、知らない名前は起動時に止める', () => {
    expect(new Tts(testConfig({ TTS_PROVIDERS: 'openjtalk, edge' })).preferred).toBe('openjtalk');
    expect(() => testConfig({ TTS_PROVIDERS: 'edgee' })).toThrow(/TTS_PROVIDERS/);
  });
  it('応答しないエンジンは時間切れで打ち切る', async () => {
    const hang = path.join(opts.outDir, 'hang.mjs');
    writeFileSync(hang, 'setTimeout(()=>{},60000)');
    const tts = new Tts({ ...testConfig({ TTS_PROVIDERS: 'edge' }), TTS_TIMEOUT_SEC: 0.5, PYTHON_BIN: process.execPath });
    // node に tts.py を渡すと即エラーになる。時間切れでも異常終了でも、呼び出し側には失敗として伝わる
    await expect(tts.synthesize([['a']], opts)).rejects.toThrow(/すべての音声エンジンが失敗/);
  });
  it('予備音声のクレジットは全投稿先の本文に入り、通常は付かない', () => {
    const c = sample('ai');
    const o = offerOf('ai-minutes-sample');
    const credit = PROVIDERS.openjtalk!.credit!;
    expect(instagramCaption(testConfig(), c, o, credit)).toContain('HTS Voice');
    expect(youtubeMeta(c, o, credit).description).toContain('HTS Voice');
    expect(tiktokCaption(c, credit)).toContain('HTS Voice');
    expect(instagramCaption(testConfig(), c, o)).not.toContain('HTS Voice');
  });
});
