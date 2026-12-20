import type { OfferBook } from './collectors/offers.ts';
import type { Config } from './config.ts';
import { isAd } from './cta.ts';
import { instagramCaption, tiktokCaption, youtubeMeta } from './generator/caption.ts';
import { AmbiguousPublishError, ApiError, errorMessage } from './lib/errors.ts';
import { request } from './lib/http.ts';
import { log } from './lib/log.ts';
import type { Store } from './lib/state.ts';
import { CHANNEL_LABEL, Discord } from './posters/discord.ts';
import { Instagram } from './posters/instagram.ts';
import { assertNotKilled } from './posters/killswitch.ts';
import { YouTube } from './posters/youtube.ts';
import type { Channel, Draft, HistoryEntry, Offer } from './types.ts';

/**
 * 下書きを各チャンネルへ投稿する。
 * 1チャンネルごとに「送信中 → 完了/失敗」を保存するので、途中で止まっても投稿済みの先へは再送しない。
 */
export async function publishDraft(cfg: Config, store: Store, book: OfferBook, id: string): Promise<HistoryEntry> {
  await assertNotKilled(store);
  const draft = await store.draft(id);
  const entry = (await store.history()).find((h) => h.id === id);
  if (!entry) throw new Error(`履歴が見つかりません: ${id}`);
  if (entry.status === 'rejected' || entry.status === 'expired') throw new Error(`この下書きは ${entry.status} なので投稿できません: ${id}`);
  const offer = book.offers.find((o) => o.id === draft.offerId);
  if (!offer || offer.status !== 'active') throw new Error(`案件 ${draft.offerId} が active ではないため投稿しません`);

  // 作ったときの枠の投稿先に限る。その後 CHANNELS から外した投稿先にも送らない
  const channels = (entry.targets ?? cfg.CHANNELS).filter((c) => cfg.CHANNELS.includes(c));
  if (channels.length === 0) throw new Error(`投稿先がありません: ${id} は ${entry.targets?.join(', ')} 用ですが、CHANNELS で無効になっています`);
  const discord = new Discord(cfg);
  entry.status = 'publishing';
  for (const channel of channels) {
    const prev = entry.channels[channel];
    if (prev?.status === 'done') continue;
    if (prev?.ambiguous) continue;
    if (prev?.status === 'sending') {
      log.warn(`${CHANNEL_LABEL[channel]}: 前回、送信中に中断しています。投稿されたか不明なので再送しません`);
      entry.channels[channel] = { ...prev, status: 'failed', ambiguous: true, error: '送信中に中断しました。実際に投稿されていないか確認してください' };
      await store.upsertHistory(entry);
      continue;
    }

    entry.channels[channel] = { status: 'sending', at: new Date().toISOString() };
    await store.upsertHistory(entry);
    try {
      const r = await send(cfg, discord, channel, draft, offer, book);
      entry.channels[channel] = { status: 'done', at: new Date().toISOString(), ...r };
      log.info(`${CHANNEL_LABEL[channel]}: 完了 ${r.url ?? ''}`);
    } catch (e) {
      entry.channels[channel] = { status: 'failed', at: new Date().toISOString(), error: errorMessage(e).slice(0, 500), ...(e instanceof AmbiguousPublishError ? { ambiguous: true } : {}) };
      if (e instanceof ApiError && e.fatal) {
        // 429 / 403 / トークン失効。残りのチャンネルにも送らず、呼び出し元で Kill Switch を作動させる
        entry.status = 'partial';
        await store.upsertHistory(entry);
        throw e;
      }
      log.error(`${CHANNEL_LABEL[channel]}: ${errorMessage(e)}`);
    }
    await store.upsertHistory(entry);
  }
  entry.status = channels.every((c) => entry.channels[c]?.status === 'done') ? 'published' : 'partial';
  await store.upsertHistory(entry);
  await discord.report(entry);
  return entry;
}

async function send(cfg: Config, discord: Discord, channel: Channel, draft: Draft, offer: Offer, book: OfferBook): Promise<{ remoteId?: string; url?: string }> {
  const { content, media } = draft;
  switch (channel) {
    case 'instagram_carousel': {
      const r = await new Instagram(cfg).postCarousel(media.carousel, instagramCaption(cfg, content, offer));
      return { remoteId: r.id, ...(r.url ? { url: r.url } : {}) };
    }
    case 'instagram_reel': {
      const r = await new Instagram(cfg).postReel(media.videoInstagram ?? media.video, media.cover, instagramCaption(cfg, content, offer, media.credit));
      return { remoteId: r.id, ...(r.url ? { url: r.url } : {}) };
    }
    case 'youtube_short': {
      const res = await request(media.video, { service: 'GitHub Pages', retries: 3, timeoutMs: 120_000 });
      const r = await new YouTube(cfg).upload({
        video: new Uint8Array(await res.arrayBuffer()),
        ...youtubeMeta(content, offer, media.credit),
        categoryId: book.categories[offer.category]!.youtubeCategoryId,
        paid: isAd(offer),
      });
      return { remoteId: r.id, url: r.url };
    }
    case 'tiktok_notice':
      await discord.tiktok(draft, tiktokCaption(content, media.credit, isAd(offer)));
      return { url: `${media.baseUrl}/` };
  }
}
