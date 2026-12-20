import { z } from 'zod';
import type { Config } from '../config.ts';
import { ApiError, QualityError, type ApiErrorKind } from '../lib/errors.ts';
import { kindFromStatus, requestJson, sleep } from '../lib/http.ts';
import { log } from '../lib/log.ts';

interface GenerateResponse {
  candidates?: { finishReason?: string; content?: { parts?: { text?: string; thought?: boolean }[] } }[];
  promptFeedback?: { blockReason?: string };
}

export function classifyGemini(status: number, body: string): ApiErrorKind {
  if (status === 400 && /API_KEY_INVALID|API key not valid|API key expired/i.test(body)) return 'auth';
  return kindFromStatus(status);
}

/** 429 の本文に入っている RetryInfo（例 "retryDelay": "23s"） */
export function retryDelaySec(message: string): number | null {
  const m = /"retryDelay":\s*"(\d+(?:\.\d+)?)s"/.exec(message);
  return m ? Math.ceil(Number(m[1])) : null;
}

export class Gemini {
  private readonly cfg: Config;
  /** 主モデルが使えなくなったら、その実行中は予備モデルに固定する */
  private models: string[];

  constructor(cfg: Config) {
    this.cfg = cfg;
    this.models = [...new Set([cfg.GEMINI_MODEL, cfg.GEMINI_FALLBACK_MODEL])];
  }

  async json<S extends z.ZodType>(schema: S, prompt: string): Promise<z.infer<S>> {
    const { $schema: _, ...jsonSchema } = z.toJSONSchema(schema) as Record<string, unknown>;
    let feedback = '';
    for (let attempt = 0; attempt < 3; attempt++) {
      const text = await this.generate(prompt + feedback, jsonSchema);
      let problem: string;
      try {
        const parsed = schema.safeParse(JSON.parse(text));
        if (parsed.success) return parsed.data;
        problem = z.prettifyError(parsed.error);
      } catch {
        problem = 'JSONとして解釈できない';
      }
      log.warn(`Gemini の出力がスキーマに合いません。再生成します: ${problem.slice(0, 300)}`);
      feedback = `\n\n# 前回の出力の形式エラー（必ず直すこと）\n${problem}`;
    }
    throw new QualityError('Gemini がスキーマどおりの出力を返しませんでした');
  }

  private async generate(prompt: string, jsonSchema: unknown): Promise<string> {
    let waited = false;
    for (;;) {
      const model = this.models[0]!;
      try {
        return await this.call(model, prompt, jsonSchema);
      } catch (e) {
        if (!(e instanceof ApiError)) throw e;
        // 毎分の上限なら指定秒だけ待てば通る。1回だけ待ち、だめなら予備モデルへ
        const delay = retryDelaySec(e.message) ?? e.retryAfterSec;
        if (e.kind === 'rate' && !waited && delay !== null && delay <= 60) {
          log.warn(`Gemini の毎分上限。${delay}秒待ちます`);
          waited = true;
          await sleep(delay * 1000);
          continue;
        }
        const switchable = e.kind === 'rate' || e.kind === 'transient' || e.status === 404;
        if (switchable && this.models.length > 1) {
          log.warn(`${model} が使えないため ${this.models[1]} に切り替えます (${e.status})`);
          this.models = this.models.slice(1);
          waited = false;
          continue;
        }
        throw e;
      }
    }
  }

  private async call(model: string, prompt: string, jsonSchema: unknown): Promise<string> {
    const data = await requestJson<GenerateResponse>(
      `${this.cfg.GEMINI_BASE_URL}/v1beta/models/${encodeURIComponent(model)}:generateContent`,
      {
        service: 'Gemini',
        method: 'POST',
        timeoutMs: 180_000,
        retries: 2,
        classify: classifyGemini,
        headers: { 'content-type': 'application/json', 'x-goog-api-key': this.cfg.GEMINI_API_KEY! },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: prompt }] }],
          // temperature などのサンプリング設定は Gemini 3.5 以降で非推奨のため送らない
          generationConfig: { responseMimeType: 'application/json', responseJsonSchema: jsonSchema },
        }),
      },
    );
    const cand = data.candidates?.[0];
    const text = cand?.content?.parts?.filter((p) => !p.thought).map((p) => p.text ?? '').join('') ?? '';
    if (!text || (cand?.finishReason && cand.finishReason !== 'STOP')) {
      throw new QualityError(`Gemini が出力を完了できませんでした (${cand?.finishReason ?? data.promptFeedback?.blockReason ?? '空の応答'})`);
    }
    return text;
  }
}
