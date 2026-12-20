/**
 * 同梱BGMを合成する。音源素材を使わず波形から計算しているので、第三者の著作権が関わらない。
 * 使い方: npm run bgm
 */
import { rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { loadConfig } from '../config.ts';
import { exec } from '../lib/exec.ts';

const RATE = 44100;
const BEAT = 60 / 104;
const BARS = 8;
const TAU = Math.PI * 2;
const CHORDS = [[57, 60, 64, 67], [53, 57, 60, 64], [48, 52, 55, 59], [55, 59, 62, 65]]; // Am7 F△7 C△7 G7
const hz = (midi: number) => 440 * 2 ** ((midi - 69) / 12);

const len = Math.round(BARS * 4 * BEAT * RATE);
const buf = new Float64Array(len);
/** 末尾を先頭に回り込ませ、ループの継ぎ目を消す */
function note(startSec: number, durSec: number, fn: (t: number) => number): void {
  const start = Math.round(startSec * RATE);
  for (let i = 0; i < durSec * RATE; i++) buf[(start + i) % len]! += fn(i / RATE);
}

let seed = 1;
const noise = () => {
  seed = (seed * 16807) % 2147483647;
  return seed / 1073741823 - 1;
};

for (let bar = 0; bar < BARS; bar++) {
  const t0 = bar * 4 * BEAT;
  const chord = CHORDS[bar % 4]!;
  const d = 4 * BEAT + 0.6;
  for (const m of chord) {
    const f = hz(m);
    note(t0, d, (t) => 0.05 * Math.min(1, t / 0.35) * Math.min(1, (d - t) / 0.6) * (Math.sin(TAU * f * t) + 0.4 * Math.sin(TAU * f * 2.003 * t)));
  }
  for (const b of [0, 1.5, 2.5]) {
    const f = hz(chord[0]! - 12);
    note(t0 + b * BEAT, 0.5, (t) => 0.22 * Math.exp(-t * 6) * Math.sin(TAU * f * t));
  }
  for (let s = 0; s < 8; s++) {
    const f = hz(chord[[0, 2, 1, 3, 2, 1, 3, 2][s]!]! + 12);
    note(t0 + s * 0.5 * BEAT, 0.6, (t) => 0.09 * Math.exp(-t * 8) * (Math.sin(TAU * f * t) + 0.3 * Math.sin(TAU * 3 * f * t)));
    note(t0 + s * 0.5 * BEAT, 0.05, (t) => 0.03 * Math.exp(-t * 90) * noise());
  }
  for (const b of [0, 2]) note(t0 + b * BEAT, 0.3, (t) => 0.38 * Math.exp(-t * 14) * Math.sin(TAU * (48 * t + 5 * (1 - Math.exp(-t * 30)))));
}

const peak = buf.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
const pcm = Buffer.alloc(len * 2);
buf.forEach((v, i) => pcm.writeInt16LE(Math.round((v / peak) * 0.9 * 32767), i * 2));

const cfg = loadConfig();
const tmp = path.join(cfg.BGM_DIR, 'tmp.raw');
const out = path.join(cfg.BGM_DIR, 'omni-loop-01.m4a');
await writeFile(tmp, pcm);
await exec(cfg.FFMPEG_BIN, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 's16le', '-ar', String(RATE), '-ac', '1', '-i', tmp, '-c:a', 'aac', '-b:a', '160k', out]);
await rm(tmp);
console.log(`作成しました: ${out}`);
