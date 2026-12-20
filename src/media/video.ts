import { mkdir, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Browser } from 'playwright';
import type { Config } from '../config.ts';
import { ctaLine, type Cta } from '../cta.ts';
import { exec, mapLimit } from '../lib/exec.ts';
import { log } from '../lib/log.ts';
import type { Category, Line, Visual } from '../types.ts';
import { renderShots, type QaReport, type Shot } from './browser.ts';
import { planCuts, zoomExpr, type Cut } from './cuts.ts';
import { headerPage, scenePage, telopPage } from './templates.ts';
import { FPS, type Narration } from './tts.ts';

export const MIN_SEC = 30;
export const MAX_SEC = 45;
const TELOP_Y = 1010;
/** スマホ上部の時計やカメラに隠れない高さ */
export const PROGRESS = { x: 84, y: 148, width: 912, height: 10 } as const;

export interface Scene {
  visual: Visual;
  lines: Line[];
}

/** 台本の最後に必ず付ける誘導シーン */
export const ctaScene = (cta: Cta): Scene => ({ visual: { layout: 'hook', heading: ctaLine(cta).heading }, lines: [ctaLine(cta).spoken] });

async function pickBgm(cfg: Config, seed: string): Promise<string | null> {
  const files = (await readdir(cfg.BGM_DIR).catch(() => [] as string[])).filter((f) => /\.(mp3|m4a|wav|ogg)$/i.test(f)).sort();
  if (files.length === 0) return null;
  const hash = [...seed].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7);
  return path.join(cfg.BGM_DIR, files[hash % files.length]!);
}

interface CutInput {
  cut: Cut;
  totalFrames: number;
  lineStart: number;
  bg: string;
  header: string;
  telop: string;
  cat: Category;
  out: string;
}

/** 1カット分: 背景にズームをかけ、その上に動かない要素（PR表示・テロップ・進行バー）を重ねる */
async function renderCut(cfg: Config, i: CutInput): Promise<void> {
  const { cut } = i;
  const frames = cut.endFrame - cut.startFrame;
  // テロップが切り替わった直後の4フレームだけ下から浮かせる。カットを割っただけの所では動かさない
  const age = `(n+${cut.startFrame - i.lineStart})`;
  const { x, y, width, height } = PROGRESS;
  const track = i.cat.theme === 'dark' ? '0xffffff@0.28' : '0x000000@0.16';
  const chain = [
    `[0:v]zoompan=z='${zoomExpr(cut.framing, frames)}':x='(iw-iw/zoom)/2':y='(ih-ih/zoom)*0.14':d=${frames}:s=1080x1920:fps=${FPS},format=yuv420p[bg]`,
    `[bg][1:v]overlay=0:0[h]`,
    `[h][2:v]overlay=x=0:y='${TELOP_Y}+22*max(0\\,1-${age}/4)':eval=frame[t]`,
    `color=c=${track}:s=${width}x${height}:r=${FPS},format=rgba[track]`,
    `color=c=0x${i.cat.accent.slice(1)}:s=${width}x${height}:r=${FPS},format=rgba[fill]`,
    `[track][fill]overlay=x='-${width}+${width}*(n+${cut.startFrame + 1})/${i.totalFrames}':y=0:eval=frame:format=auto[bar]`,
    `[t][bar]overlay=${x}:${y}:shortest=0[v]`,
  ];
  await exec(cfg.FFMPEG_BIN, [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-i', i.bg, '-i', i.header, '-i', i.telop,
    '-filter_complex', chain.join(';'), '-map', '[v]',
    '-frames:v', String(frames), '-r', String(FPS),
    // スレッド数を絞らないとコア数に比例してメモリを使い、2本同時のエンコードで1GBを超える
    '-threads', '4', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '19', '-maxrate', '10M', '-bufsize', '20M',
    '-profile:v', 'high', '-pix_fmt', 'yuv420p', '-g', String(FPS * 2), '-flags', '+cgop',
    '-video_track_timescale', '30000', i.out,
  ]);
}

async function renderAudio(cfg: Config, n: Narration, bgm: string | null, out: string): Promise<void> {
  const lines = n.scenes.flatMap((s) => s.lines);
  const dur = n.durationSec.toFixed(4);
  const chain = lines.map((l, i) => {
    const slot = ((l.endFrame - l.startFrame) / FPS).toFixed(5);
    return `[${i}:a]atrim=start=${l.trimStart.toFixed(4)},asetpts=PTS-STARTPTS,aresample=48000,aformat=sample_fmts=fltp:channel_layouts=mono,apad=whole_dur=${slot},atrim=end=${slot}[a${i}]`;
  });
  chain.push(`${lines.map((_, i) => `[a${i}]`).join('')}concat=n=${lines.length}:v=0:a=1,loudnorm=I=-15:TP=-1.5:LRA=9,aresample=48000,aformat=channel_layouts=stereo[voice]`);
  if (bgm) {
    chain.push(`[${lines.length}:a]aresample=48000,aformat=channel_layouts=stereo,volume=0.10,atrim=end=${dur},afade=t=in:d=0.4,afade=t=out:st=${Math.max(0, n.durationSec - 1.2).toFixed(3)}:d=1.2[bgm]`);
    chain.push(`[voice][bgm]amix=inputs=2:duration=first:normalize=0,alimiter=limit=0.95[mix]`);
  }
  await exec(cfg.FFMPEG_BIN, [
    '-hide_banner', '-loglevel', 'error', '-y',
    ...lines.flatMap((l) => ['-i', l.audio]),
    ...(bgm ? ['-stream_loop', '-1', '-i', bgm] : []),
    '-filter_complex', chain.join(';'), '-map', bgm ? '[mix]' : '[voice]',
    '-t', dur, '-c:a', 'aac', '-b:a', '128k', '-ar', '48000', out,
  ]);
}

export interface VideoProbe {
  durationSec: number;
  width: number;
  height: number;
  videoCodec: string;
  audioCodec: string;
  fps: string;
}

export async function probe(cfg: Pick<Config, 'FFPROBE_BIN'>, file: string): Promise<VideoProbe> {
  const raw = await exec(cfg.FFPROBE_BIN, ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', file]);
  const j = JSON.parse(raw) as { streams: Record<string, any>[]; format: { duration: string } };
  const v = j.streams.find((s) => s.codec_type === 'video');
  const a = j.streams.find((s) => s.codec_type === 'audio');
  if (!v || !a) throw new Error(`映像または音声トラックがありません: ${file}`);
  return { durationSec: Number(j.format.duration), width: v.width, height: v.height, videoCodec: v.codec_name, audioCodec: a.codec_name, fps: v.r_frame_rate };
}

export interface VideoInput {
  id: string;
  scenes: Scene[];
  narration: Narration;
  cat: Category;
  workDir: string;
  outFile: string;
  /** 指定すると、1シーン目の静止画をカバー画像として書き出す */
  coverFile?: string;
  assets?: Record<string, string>;
  /** 省略時はPR表示あり */
  ad?: boolean;
}

export async function renderVideo(cfg: Config, browser: Browser, input: VideoInput): Promise<{ probe: VideoProbe; qa: QaReport[]; cuts: Cut[] }> {
  const { scenes, narration, cat, workDir } = input;
  const assets = input.assets ?? {};
  await mkdir(workDir, { recursive: true });
  const frame = { width: 1080, height: 1920, assets };
  const header = path.join(workDir, 'header.png');
  const bg = scenes.map((_, i) => path.join(workDir, `bg_${i}.png`));
  const telop = scenes.map((s, i) => s.lines.map((_, j) => path.join(workDir, `telop_${i}_${j}.png`)));
  const shots: Shot[] = [
    { html: headerPage(cat, input.ad), file: header, width: 1080, height: 300, transparent: true },
    ...scenes.map((s, i) => ({ ...frame, html: scenePage(s.visual, cat, { header: false, opening: i === 0, ...(input.ad === undefined ? {} : { ad: input.ad }) }), file: bg[i]!, scale: 2 })),
    ...scenes.flatMap((s, i) =>
      s.lines.map((l, j) => ({ html: telopPage(l, cat, i === 0 && j === 0), file: telop[i]![j]!, width: 1080, height: 400, transparent: true })),
    ),
    ...(input.coverFile ? [{ ...frame, html: scenePage(scenes[0]!.visual, cat, { opening: true, ...(input.ad === undefined ? {} : { ad: input.ad }) }), file: input.coverFile }] : []),
  ];
  const qa = await renderShots(browser, shots);

  const bgm = await pickBgm(cfg, input.id);
  if (!bgm) log.warn('assets/bgm/ に音源がないため、BGMなしで作成します');
  const cuts = planCuts(narration);
  const clips = cuts.map((_, i) => path.join(workDir, `cut_${String(i).padStart(2, '0')}.mp4`));
  const audio = path.join(workDir, 'audio.m4a');
  await Promise.all([
    renderAudio(cfg, narration, bgm, audio),
    mapLimit(cuts, 2, (cut, i) =>
      renderCut(cfg, {
        cut, cat, header, totalFrames: narration.totalFrames, out: clips[i]!,
        bg: bg[cut.scene]!, telop: telop[cut.scene]![cut.line]!, lineStart: narration.scenes[cut.scene]!.lines[cut.line]!.startFrame,
      }),
    ),
  ]);
  const list = path.join(workDir, 'concat.txt');
  await writeFile(list, clips.map((c) => `file '${c.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`).join('\n'));
  await exec(cfg.FFMPEG_BIN, [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'concat', '-safe', '0', '-i', list, '-i', audio,
    '-map', '0:v', '-map', '1:a', '-c', 'copy', '-t', narration.durationSec.toFixed(4), '-movflags', '+faststart', input.outFile,
  ]);
  return { probe: await probe(cfg, input.outFile), qa, cuts };
}
