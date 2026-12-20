import path from 'node:path';
import { ROOT, type Config } from '../config.ts';
import { errorMessage } from '../lib/errors.ts';
import { exec } from '../lib/exec.ts';
import { log } from '../lib/log.ts';
import { charCount } from '../lib/text.ts';

export const FPS = 30;
const LINE_GAP = 0.14;
const SCENE_GAP = 0.2;
const LEAD = 0.05;

export interface RawLine {
  file: string;
  /** 音声ファイル内の発話区間(秒) */
  start: number;
  end: number;
  /** [開始秒, 読み上げた文字]。時刻が取れない音声では空 */
  words?: [number, string][];
  /** テロップの改行にあたる時刻(秒)。カットを割る位置に使う */
  breakAt?: number;
}

export interface TimedLine {
  audio: string;
  /** 音声ファイル内で切り出す開始位置(秒) */
  trimStart: number;
  /** 動画全体での表示開始・終了フレーム */
  startFrame: number;
  endFrame: number;
  breakFrame?: number;
}
export interface Narration {
  scenes: { startFrame: number; endFrame: number; lines: TimedLine[] }[];
  totalFrames: number;
  durationSec: number;
}

/** 発話区間に合わせて全シーンの時間割を作る。音ズレが積もらないよう全部フレーム単位にそろえる */
export function buildTimeline(sceneLines: RawLine[][]): Narration {
  let frame = 0;
  const scenes = sceneLines.map((lines) => {
    const startFrame = frame;
    const timed = lines.map((l, i) => {
      const gap = i === lines.length - 1 ? SCENE_GAP : LINE_GAP;
      const trimStart = Math.max(0, l.start - LEAD);
      const frames = Math.ceil((l.end - trimStart + gap) * FPS);
      const t: TimedLine = { audio: l.file, trimStart, startFrame: frame, endFrame: frame + frames };
      if (l.breakAt !== undefined) t.breakFrame = frame + Math.round((l.breakAt - trimStart) * FPS);
      frame += frames;
      return t;
    });
    return { startFrame, endFrame: frame, lines: timed };
  });
  return { scenes, totalFrames: frame, durationSec: frame / FPS };
}

/** テロップの1行目を読み終える時刻。単語の時刻がなければ文字数の比で見積もる */
export function breakTime(text: string, line: RawLine): number | undefined {
  const [first, second] = text.split('\n');
  if (!first || !second) return undefined;
  const target = charCount(first);
  let read = 0;
  for (const [at, word] of line.words ?? []) {
    if (read >= target) return at;
    read += charCount(word);
  }
  return line.start + (line.end - line.start) * (target / (target + charCount(second)));
}

interface SynthInput {
  lines: string[];
  voice: string;
  ratePercent: number;
  outDir: string;
}

/**
 * 音声エンジンの差し替え口。新しいエンジンは PROVIDERS に1つ足せば、
 * 環境変数 TTS_PROVIDERS に名前を書いて使える。
 */
export interface TtsProvider {
  /** 利用条件として投稿に載せる必要があるクレジット */
  credit?: string;
  synthesize(cfg: Config, input: SynthInput): Promise<RawLine[]>;
}

const python =
  (engine: 'edge' | 'openjtalk', pickVoice: (v: string) => string = (v) => v) =>
  async (cfg: Config, { lines, voice, ratePercent, outDir }: SynthInput): Promise<RawLine[]> => {
    const out = await exec(cfg.PYTHON_BIN, [path.join(ROOT, 'scripts', 'tts.py')], {
      input: JSON.stringify({ engine, voice: pickVoice(voice), rate: ratePercent, outDir, lines }),
      env: { PYTHONUTF8: '1' },
      timeoutMs: cfg.TTS_TIMEOUT_SEC * 1000,
    });
    return (JSON.parse(out) as { lines: RawLine[] }).lines;
  };

export const PROVIDERS: Record<string, TtsProvider> = {
  edge: { synthesize: python('edge') },
  // 特定の声だけが使えなくなった場合に備え、もう一方の標準音声で試す
  'edge-alt': { synthesize: python('edge', (v) => (v.includes('Nanami') ? 'ja-JP-KeitaNeural' : 'ja-JP-NanamiNeural')) },
  // 通信を一切使わないので、外部サービスが全滅していても動く
  openjtalk: {
    synthesize: python('openjtalk'),
    credit: '音声: Open JTalk / HTS Voice "Mei" (CC BY 3.0) MMDAgent Project Team',
  },
};

export class Tts {
  private readonly cfg: Config;
  /** 失敗したエンジンは、この実行の間は使わない。途中で声が変わるのも防ぐ */
  private names: string[];
  readonly preferred: string;

  constructor(cfg: Config) {
    this.cfg = cfg;
    this.names = [...cfg.TTS_PROVIDERS];
    this.preferred = this.names[0]!;
  }
  get active(): string {
    return this.names[0]!;
  }
  get credit(): string | undefined {
    return PROVIDERS[this.active]?.credit;
  }

  async synthesize(sceneTexts: string[][], opts: { voice: string; ratePercent: number; outDir: string }): Promise<RawLine[][]> {
    const texts = sceneTexts.flat();
    const failures: string[] = [];
    while (this.names.length > 0) {
      const name = this.active;
      try {
        const lines = await PROVIDERS[name]!.synthesize(this.cfg, {
          lines: texts.map((t) => t.replace(/\n/g, '')), voice: opts.voice, ratePercent: opts.ratePercent, outDir: path.join(opts.outDir, name),
        });
        if (lines.length !== texts.length) throw new Error(`音声の数が合いません (${lines.length}/${texts.length})`);
        let i = 0;
        return sceneTexts.map((s) =>
          s.map((text) => {
            const l = lines[i++]!;
            const at = breakTime(text, l);
            return at === undefined ? l : { ...l, breakAt: at };
          }),
        );
      } catch (e) {
        const reason = errorMessage(e).trim().split('\n').at(-1)!.slice(0, 300);
        failures.push(`${name}: ${reason}`);
        if (this.names.length === 1) break;
        log.warn(`音声エンジン ${name} が使えないため ${this.names[1]} に切り替えます: ${reason}`);
        this.names.shift();
      }
    }
    throw new Error(`すべての音声エンジンが失敗しました:\n${failures.join('\n')}`);
  }
}
