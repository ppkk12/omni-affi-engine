import { FPS, type Narration } from './tts.ts';

/** これより長く同じ画面が続いたらカットを割る */
export const MAX_CUT_SEC = 2.8;
/** 冒頭の速いズームにかける時間。最初の2秒で指を止めるため */
const HOOK_FRAMES = 2 * FPS;

export interface Cut {
  scene: number;
  line: number;
  startFrame: number;
  endFrame: number;
  /** hook: 冒頭の速い寄り / in・out: ゆっくりした寄り引き / punch: 同じ画面のまま一段寄ったカット */
  framing: 'hook' | 'in' | 'out' | 'punch';
}

export function planCuts(n: Narration): Cut[] {
  const max = Math.round(MAX_CUT_SEC * FPS);
  const cuts: Cut[] = [];
  n.scenes.forEach((s, scene) => {
    let step = 0;
    s.lines.forEach((l, line) => {
      const marks = [l.startFrame];
      if (l.endFrame - l.startFrame > max) {
        // テロップの切れ目で割る。片側が短すぎる・長すぎるときは等分にする
        const b = l.breakFrame ?? 0;
        const usable = b - l.startFrame >= FPS * 0.8 && l.endFrame - b >= FPS * 0.8 && b - l.startFrame <= max && l.endFrame - b <= max;
        if (usable) marks.push(b);
        else {
          const parts = Math.ceil((l.endFrame - l.startFrame) / max);
          for (let i = 1; i < parts; i++) marks.push(l.startFrame + Math.round(((l.endFrame - l.startFrame) * i) / parts));
        }
      }
      marks.forEach((start, i) => {
        const framing = scene === 0 && step === 0 ? 'hook' : step % 2 === 1 ? 'punch' : scene % 2 === 0 ? 'in' : 'out';
        cuts.push({ scene, line, startFrame: start, endFrame: marks[i + 1] ?? l.endFrame, framing });
        step++;
      });
    });
  });
  return cuts;
}

/** FFmpeg の zoompan に渡す拡大率の式。on はカット内のフレーム番号 */
export function zoomExpr(framing: Cut['framing'], frames: number): string {
  const p = `on/${Math.max(frames - 1, 1)}`;
  switch (framing) {
    case 'hook':
      return `1+0.16*(1-pow(1-min(on/${HOOK_FRAMES},1),3))`;
    case 'in':
      return `1+0.05*${p}`;
    case 'out':
      return `1.05-0.05*${p}`;
    case 'punch':
      return `1.11+0.03*${p}`;
  }
}
