import { randomBytes } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { structureOf } from './analytics/patterns.ts';
import { loadOffers, usableOffers } from './collectors/offers.ts';
import { recentEntries, selectTopic } from './collectors/select.ts';
import { collectTrends } from './collectors/trends.ts';
import { isAd } from './cta.ts';
import { missingKeys, requireKeys, type Config } from './config.ts';
import { instagramCaption, tiktokCaption } from './generator/caption.ts';
import { Gemini } from './generator/gemini.ts';
import { generateHook } from './generator/hooks.ts';
import { SCRIPT_MAX, SCRIPT_MIN } from './generator/rules.ts';
import { generateContent, polish } from './generator/script.ts';
import { log } from './lib/log.ts';
import type { Store } from './lib/state.ts';
import { charCount } from './lib/text.ts';
import { expireDrafts } from './maintenance.ts';
import { buildMedia, type BuiltMedia } from './media/build.ts';
import { withBrowser } from './media/browser.ts';
import { capturePage, type Capture } from './media/capture.ts';
import { hostMedia } from './media/host.ts';
import { Discord } from './posters/discord.ts';
import { assertNotKilled } from './posters/killswitch.ts';
import { publishDraft } from './publish.ts';
import { waitForSlot } from './slot.ts';
import type { Content, HistoryEntry } from './types.ts';

export function newId(now = new Date()): string {
  const jst = new Date(now.getTime() + 9 * 3_600_000).toISOString();
  return `${jst.slice(0, 10).replace(/-/g, '')}-${jst.slice(11, 16).replace(':', '')}-${randomBytes(3).toString('hex')}`;
}

export async function captureOffer(cfg: Config, id: string, url: string): Promise<Capture | null> {
  const dir = path.join(cfg.OUT_DIR, id);
  await mkdir(dir, { recursive: true });
  return withBrowser((b) => capturePage(b, url, path.join(dir, 'capture.jpg')));
}

export interface RunResult {
  id: string;
  content: Content;
  media: BuiltMedia;
  entry: HistoryEntry | null;
}

export async function runPipeline(cfg: Config, store: Store, opts: { dry: boolean }): Promise<RunResult> {
  if (opts.dry) {
    if (!cfg.GEMINI_API_KEY) requireKeys({ ...cfg, MODE: 'autopilot' }, 'generate');
  } else {
    await assertNotKilled(store);
    requireKeys(cfg, 'generate');
    if (cfg.MODE === 'autopilot') requireKeys(cfg, 'publish');
    else {
      const missing = missingKeys(cfg, 'publish');
      if (missing.length > 0) log.warn(`承認後の投稿に必要な設定がまだありません: ${missing.join(', ')}`);
    }
  }

  // 1. ネタ選び
  const book = await loadOffers(cfg);
  const offers = usableOffers(book.offers, { dry: opts.dry, maxAgeDays: cfg.OFFER_FACT_MAX_AGE_DAYS });
  if (opts.dry === false && !cfg.SLOT) log.info('投稿枠の指定がないため、使える投稿先すべてに送ります');
  const [trends, history, metrics, queue] = await Promise.all([collectTrends(cfg), store.history(), store.metrics(), store.queue()]);
  const gemini = new Gemini(cfg);
  const topic = await selectTopic(gemini, cfg, { offers, trends, history, metrics, queue });
  const cat = book.categories[topic.offer.category]!;
  log.info(`ネタ決定: ${topic.offer.name} / ${topic.angle}${topic.trend ? ` / トレンド: ${topic.trend.title}` : ''}`);

  const id = newId();
  const capture = topic.offer.previewUrl ? await captureOffer(cfg, id, topic.offer.previewUrl) : null;
  // 実画面が1枚入るので、合計を5〜7枚に保つため本編を1枚減らす
  if (capture) topic.maxSlides = 4;

  // 2. フック → 台本 → 検閲
  const hook = await generateHook(gemini, topic, {
    pharma: cat.pharmaRules,
    metrics,
    pastHooks: recentEntries(history, cfg.TOPIC_COOLDOWN_DAYS).map((h) => h.hook),
  });
  const first = await polish(gemini, cfg, topic, cat.pharmaRules, await generateContent(gemini, topic, hook));
  let score = first.score;

  // 3. 画像と動画
  const { content, media } = await buildMedia(cfg, {
    id, offer: topic.offer, cat, capture, content: first.content,
    fixDuration: async (current, seconds) => {
      const total = current.video.scenes.flatMap((s) => s.lines).reduce((n, l) => n + charCount(l.text), 0);
      const target = Math.min(SCRIPT_MAX, Math.max(SCRIPT_MIN, Math.round((total * 37) / seconds)));
      const fixed = await polish(gemini, cfg, topic, cat.pharmaRules, current, [
        { code: 'duration', where: '動画全体', message: `音声にすると${seconds.toFixed(1)}秒だった。合計${total}字を約${target}字に${target < total ? '減らす' : '増やす'}`, points: 20, block: true },
      ]);
      score = fixed.score;
      return fixed.content;
    },
  });
  if (opts.dry) return { id, content, media, entry: null };
  if (media.backupVoice) await new Discord(cfg).notice('予備の音声で作成しました', `通常の音声(${cfg.TTS_PROVIDERS[0]})が使えないため、${media.backupVoice} を使いました。続く場合は TTS_PROVIDERS を見直してください。`);

  // 4. 公開URLに置いて、下書きとして保存
  const keep = await expireDrafts(cfg, store);
  const manifest = await hostMedia(cfg, id, media, tiktokCaption(content, media.credit, isAd(topic.offer)), keep);
  const createdAt = new Date().toISOString();
  const draft = { id, createdAt, offerId: topic.offer.id, content, media: manifest };
  const entry: HistoryEntry = {
    id, createdAt, offerId: topic.offer.id, category: topic.offer.category, angle: topic.angle, hook: hook.text, hookType: hook.type,
    trendTitle: topic.trend?.title ?? null, trendUrl: topic.trend?.url ?? null, score, status: 'pending', channels: {},
    targets: cfg.CHANNELS, ...(cfg.SLOT ? { slot: cfg.SLOT } : {}), ...(topic.purpose ? { purpose: topic.purpose } : {}),
    structure: structureOf(content), ...(topic.sequel ? { sequelOf: topic.sequel.sourceId } : {}),
  };
  await store.saveDraft(draft);
  await store.upsertHistory(entry);
  if (topic.sequel) await store.saveQueue(queue.map((q) => (q.id === topic.sequel!.id ? { ...q, status: 'used' as const } : q)));

  // 5. 承認待ち、または自動投稿
  if (cfg.MODE === 'approval') {
    await new Discord(cfg).preview(draft, entry, topic.offer, instagramCaption(cfg, content, topic.offer), media.carousel);
    log.info(`承認待ちです: ${id}`);
    return { id, content, media, entry };
  }
  await waitForSlot(cfg.SLOT);
  return { id, content, media, entry: await publishDraft(cfg, store, book, id) };
}
