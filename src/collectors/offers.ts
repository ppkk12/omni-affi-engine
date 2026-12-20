import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { ROOT, type Config } from '../config.ts';
import { ConfigError } from '../lib/errors.ts';
import { log } from '../lib/log.ts';
import { normalize } from '../lib/text.ts';
import { daysSince } from '../lib/state.ts';
import { OfferFileSchema, type Category, type Offer } from '../types.ts';

export interface OfferBook {
  categories: Record<string, Category>;
  offers: Offer[];
}

/**
 * config/offers.json（公開）に、OFFERS_JSON（Secret）の提携案件を足して使う。
 * 単価や提携先を公開リポジトリに置かないための分離で、見た目や声の設定は公開側だけで決まる。
 * Secret に categories まで入っている場合は、ファイルを使わず丸ごと置き換える。
 */
export async function loadOffers(cfg: Pick<Config, 'OFFERS_JSON'>): Promise<OfferBook> {
  const parse = (name: string, raw: string): { categories?: unknown; offers?: unknown[] } => {
    try {
      return JSON.parse(raw) as { categories?: unknown; offers?: unknown[] };
    } catch {
      // 例外の文面には中身の一部が入るので、Secret がログに出ないよう作り直す
      throw new ConfigError(`${name} が正しいJSONではありません`);
    }
  };
  const secret = cfg.OFFERS_JSON ? parse('OFFERS_JSON', cfg.OFFERS_JSON) : null;
  let json: unknown = secret;
  if (!secret?.categories) {
    const base = parse('config/offers.json', await readFile(path.join(ROOT, 'config', 'offers.json'), 'utf8'));
    json = { ...base, offers: [...(base.offers ?? []), ...(secret?.offers ?? [])] };
  }
  const parsed = OfferFileSchema.safeParse(json);
  if (!parsed.success) throw new ConfigError(`offers.json の形式が不正です:\n${z.prettifyError(parsed.error)}`);
  const ids = new Set<string>();
  for (const o of parsed.data.offers) {
    if (ids.has(o.id)) throw new ConfigError(`offers.json の id が重複しています: ${o.id}`);
    ids.add(o.id);
    if (!parsed.data.categories[o.category]) throw new ConfigError(`${o.id}: 未定義のカテゴリ "${o.category}"`);
  }
  const words = parsed.data.offers.flatMap((o) => (o.status !== 'paused' && o.commentDm ? [{ id: o.id, w: normalize(o.commentDm.keyword) }] : []));
  for (const a of words) {
    const clash = words.find((b) => b.id !== a.id && b.w.includes(a.w));
    // 「AI」と「AI議事録」のように含み合うと、違う案件のリンクを送ってしまう
    if (clash) throw new ConfigError(`commentDm のキーワードが重なっています: ${a.id} と ${clash.id}`);
  }
  return parsed.data;
}

const isPlaceholder = (url: string) => /(^|\.)example\.(com|net|org)$/.test(new URL(url).hostname);

export function usableOffers(offers: Offer[], opts: { dry: boolean; maxAgeDays: number; now?: Date }): Offer[] {
  // 本物のネタがあるなら、試し生成でも架空の見本は使わない
  const samples = opts.dry && !offers.some((o) => o.status === 'active');
  const usable = offers.filter((o) => {
    if (o.status === 'paused') return false;
    if (samples) return true;
    if (o.status === 'sample') return false;
    if (o.affiliateUrl && isPlaceholder(o.affiliateUrl)) {
      log.warn(`${o.id}: affiliateUrl が仮のURLなので除外しました`);
      return false;
    }
    if (daysSince(o.factsCheckedAt, opts.now) > opts.maxAgeDays) {
      log.warn(`${o.id}: facts の確認日が ${opts.maxAgeDays} 日より古いので除外しました。価格を確認し factsCheckedAt を更新してください`);
      return false;
    }
    return true;
  });
  if (usable.length === 0) {
    throw new ConfigError('投稿に使える案件がありません。config/offers.json に status: "active" の案件を登録してください（sample は --dry 専用）');
  }
  return usable;
}
