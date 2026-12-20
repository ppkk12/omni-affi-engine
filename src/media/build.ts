import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import type { Browser } from 'playwright';
import type { Config } from '../config.ts';
import { instagramCta, isAd, profileCta } from '../cta.ts';
import { QualityError } from '../lib/errors.ts';
import { log } from '../lib/log.ts';
import type { Category, Content, Offer, ScreenshotVisual, Visual } from '../types.ts';
import { renderShots, withBrowser, type QaReport } from './browser.ts';
import type { Capture } from './capture.ts';
import type { Cut } from './cuts.ts';
import { carouselPages } from './templates.ts';
import { Tts, buildTimeline, type Narration } from './tts.ts';
import { MAX_SEC, MIN_SEC, ctaScene, renderVideo, type Scene, type VideoProbe } from './video.ts';

export interface BuiltMedia {
  dir: string;
  carousel: string[];
  video: string;
  /** コメント誘導を使うときだけ作る、Instagram専用の動画 */
  videoInstagram?: string;
  cover: string;
  probe: VideoProbe;
  qa: QaReport[];
  cuts: Cut[];
  /** 音声の利用条件として投稿に載せるクレジット */
  credit?: string;
  /** 予備の音声エンジンに切り替わったときの名前 */
  backupVoice?: string;
}

/** 話速は1.18倍で固定。尺が合わないときは速さを変えず、台本の長さで調整する */
const RATE_PERCENT = 18;

/** カルーセルの3枚目（表紙→1枚目→実画面）に差し込む */
export function withScreenshot(slides: Visual[], shot: ScreenshotVisual | null): Visual[] {
  return shot ? [...slides.slice(0, 1), shot, ...slides.slice(1)] : slides;
}

/** 動画では3シーン目の絵だけを実画面に差し替える。話す内容とテロップはそのまま */
export function scenesWithScreenshot(scenes: Scene[], shot: ScreenshotVisual | null): Scene[] {
  const at = Math.min(2, scenes.length - 1);
  return shot && at > 0 ? scenes.map((s, i) => (i === at ? { ...s, visual: shot } : s)) : scenes;
}

interface Timelines {
  main: Narration;
  instagram: Narration | null;
  ok: boolean;
}

/** 尺が 30〜45秒に収まらなければ ok:false を返し、台本の書き直しに回す */
async function narrate(tts: Tts, content: Content, ctas: Scene[], cat: Category, workDir: string): Promise<Timelines> {
  const texts = [...content.video.scenes, ...ctas].map((s) => s.lines.map((l) => l.text));
  const raw = await tts.synthesize(texts, { voice: cat.voice, ratePercent: RATE_PERCENT, outDir: path.join(workDir, 'voice') });
  const body = raw.slice(0, content.video.scenes.length);
  const [main, instagram] = raw.slice(content.video.scenes.length).map((c) => buildTimeline([...body, c]));
  const all = [main!, ...(instagram ? [instagram] : [])];
  const t: Timelines = { main: main!, instagram: instagram ?? null, ok: all.every((n) => n.durationSec >= MIN_SEC && n.durationSec <= MAX_SEC) };
  log.info(`ナレーション ${t.main.durationSec.toFixed(1)}秒 (${tts.active})${t.ok ? '' : '（範囲外）'}`);
  return t;
}

export async function buildMedia(
  cfg: Config,
  input: {
    id: string;
    content: Content;
    offer: Offer;
    cat: Category;
    capture?: Capture | null;
    /** 尺が合わないときの台本修正。渡さなければ不合格として終了する */
    fixDuration?: (content: Content, seconds: number) => Promise<Content>;
  },
): Promise<{ content: Content; media: BuiltMedia }> {
  const { id, offer, cat } = input;
  let { content } = input;
  const dir = path.join(cfg.OUT_DIR, id);
  const workDir = path.join(dir, 'work');
  await mkdir(workDir, { recursive: true });

  const igCta = instagramCta(cfg, offer);
  const ctas = [ctaScene(profileCta(offer)), ...(igCta.kind === 'comment' ? [ctaScene(igCta)] : [])];
  const tts = new Tts(cfg);
  let voice = await narrate(tts, content, ctas, cat, workDir);
  for (let i = 0; !voice.ok && input.fixDuration && i < 2; i++) {
    content = await input.fixDuration(content, voice.main.durationSec);
    voice = await narrate(tts, content, ctas, cat, workDir);
  }
  if (!voice.ok) throw new QualityError(`動画が${voice.main.durationSec.toFixed(1)}秒で、${MIN_SEC}〜${MAX_SEC}秒に収まりません`);

  const build = async (browser: Browser, capture: Capture | null): Promise<BuiltMedia> => {
    const shot: ScreenshotVisual | null = capture ? { layout: 'screenshot', heading: '実際の公式ページ', host: capture.host, date: capture.date } : null;
    const assets: Record<string, string> = capture ? { 'capture.jpg': capture.file } : {};
    const slides = withScreenshot(content.carousel.slides, shot);
    const pages = carouselPages(
      { cover: content.carousel.cover, slides },
      { cat, brand: cfg.BRAND_NAME, profileLinkId: offer.profileLinkId, ad: isAd(offer), ...(igCta.kind === 'comment' ? { commentKeyword: igCta.keyword } : {}) },
    );
    const carousel = pages.map((_, i) => path.join(dir, `slide_${i + 1}.jpg`));
    const qa = await renderShots(browser, pages.map((html, i) => ({ html, file: carousel[i]!, width: 1080, height: 1350, assets })));
    const scenes = scenesWithScreenshot(content.video.scenes, shot);
    const render = (cta: Scene, narration: Narration, name: string, coverFile?: string) =>
      renderVideo(cfg, browser, { id, narration, cat, assets, ad: isAd(offer), workDir: path.join(workDir, name), outFile: path.join(dir, `${name}.mp4`), scenes: [...scenes, cta], ...(coverFile ? { coverFile } : {}) });
    const cover = path.join(dir, 'cover.jpg');
    const v = await render(ctas[0]!, voice.main, 'short', cover);
    const ig = voice.instagram ? await render(ctas[1]!, voice.instagram, 'short_instagram') : null;
    return {
      dir, carousel, cover, video: path.join(dir, 'short.mp4'), probe: v.probe, cuts: v.cuts, qa: [...qa, ...v.qa, ...(ig?.qa ?? [])],
      ...(ig ? { videoInstagram: path.join(dir, 'short_instagram.mp4') } : {}),
      ...(tts.credit ? { credit: tts.credit } : {}),
      ...(tts.active !== tts.preferred ? { backupVoice: tts.active } : {}),
    };
  };
  const media = await withBrowser((browser) => build(browser, input.capture ?? null));
  await rm(workDir, { recursive: true, force: true });
  log.info(`素材完成: 画像${media.carousel.length}枚 / 動画${media.probe.durationSec.toFixed(1)}秒 / ${media.cuts.length}カット`);
  return { content, media };
}
