import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { Gemini, classifyGemini, retryDelaySec } from '../src/generator/gemini.ts';
import { polish } from '../src/generator/script.ts';
import type { Content } from '../src/types.ts';
import { mockServer, offerOf, reply, sample, testConfig, type Handler } from './helpers.ts';

const ok = (v: unknown) => ({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify(v) }] } }] });
let close: (() => Promise<void>) | undefined;
afterEach(async () => close?.());
async function setup(h: Handler, env = {}) {
  const s = await mockServer(h);
  close = s.close;
  const cfg = testConfig({ GEMINI_API_KEY: 'test-key', GEMINI_BASE_URL: s.url, ...env });
  return { s, cfg, g: new Gemini(cfg) };
}
const Schema = z.object({ a: z.number() });

describe('Gemini', () => {
  it('キーはヘッダーで送り、構造化出力を指定する', async () => {
    const { s, g } = await setup((_, res) => reply(res, 200, ok({ a: 1 })));
    expect(await g.json(Schema, 'p')).toEqual({ a: 1 });
    const c = s.calls[0]!;
    expect(c.path).toBe('/v1beta/models/gemini-3.8-flash:generateContent');
    expect(c.headers['x-goog-api-key']).toBe('test-key');
    expect(c.json.generationConfig.responseJsonSchema.required).toEqual(['a']);
  });
  it('429なら予備モデルへ、両方429なら rate エラーで止まる', async () => {
    const a = await setup((c, res) => (c.path.includes('lite') ? reply(res, 200, ok({ a: 2 })) : reply(res, 429, { error: {} })));
    expect(await a.g.json(Schema, 'p')).toEqual({ a: 2 });
    await a.s.close();
    const b = await setup((_, res) => reply(res, 429, { error: {} }));
    await expect(b.g.json(Schema, 'p')).rejects.toMatchObject({ kind: 'rate', fatal: true });
    expect(b.s.calls).toHaveLength(2);
  });
  it('無効なキーは auth、403は forbidden', async () => {
    expect(classifyGemini(400, '{"reason":"API_KEY_INVALID"}')).toBe('auth');
    expect(classifyGemini(403, '')).toBe('forbidden');
    expect(retryDelaySec('"retryDelay": "23.4s"')).toBe(24);
  });
  it('形式エラーは内容を伝えて再生成する', async () => {
    let n = 0;
    const { s, g } = await setup((_, res) => reply(res, 200, ok(n++ === 0 ? { a: 'x' } : { a: 3 })));
    expect(await g.json(Schema, 'p')).toEqual({ a: 3 });
    expect(s.calls[1]!.json.contents[0].parts[0].text).toContain('形式エラー');
  });
});

describe('検閲とリライト', () => {
  const topic = { offer: offerOf('ai-minutes-sample'), trend: null, angle: 'a', pain: 'p' };
  const isCritic = (c: { json: any }) => 'issues' in c.json.generationConfig.responseJsonSchema.properties;
  const bad = (): Content => ({ ...sample('ai'), caption: `${sample('ai').caption}\nいかがでしたか？絶対に損しません。` });

  it('NG表現を機械判定で見つけ、リライト後に合格させる', async () => {
    const { s, cfg, g } = await setup((c, res) => reply(res, 200, ok(isCritic(c) ? { issues: [] } : sample('ai'))));
    const r = await polish(g, cfg, topic, false, bad());
    expect(r.score).toBe(100);
    expect(s.calls.map(isCritic)).toEqual([false, true]);
    expect(s.calls[0]!.json.contents[0].parts[0].text).toContain('いかがでしたか');
  });
  it('本文にない引用への指摘は無視し、実在する重大な指摘では書き直す', async () => {
    let critics = 0;
    const { cfg, g, s } = await setup((c, res) => {
      if (!isCritic(c)) return reply(res, 200, ok(sample('ai')));
      const quote = critics++ === 0 ? '一覧で残ります' : '存在しない文';
      reply(res, 200, ok({ issues: [{ category: 'unsupported_claim', quote, points: 20, fix: '直す' }] }));
    });
    expect((await polish(g, cfg, topic, false, sample('ai'))).score).toBe(100);
    expect(s.calls.map(isCritic)).toEqual([true, false, true]);
  });
  it('直らなければ投稿せずに終わる', async () => {
    const { cfg, g } = await setup((_, res) => reply(res, 200, ok(bad())));
    await expect(polish(g, cfg, topic, false, bad())).rejects.toThrow(/見送りました/);
  });
});
