import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { XMLParser } from 'fast-xml-parser';
import { ROOT, type Config } from '../config.ts';
import { errorMessage } from '../lib/errors.ts';
import { request, requestJson } from '../lib/http.ts';
import { log } from '../lib/log.ts';
import { truncate } from '../lib/text.ts';
import { SourcesSchema, type Trend } from '../types.ts';

const MAX_AGE_HOURS = 72;
const trendId = (url: string) => createHash('sha256').update(url).digest('hex').slice(0, 10);

const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@', parseTagValue: false });
const asArray = <T>(v: T | T[] | undefined): T[] => (v === undefined ? [] : Array.isArray(v) ? v : [v]);
const asText = (v: unknown): string => {
  if (typeof v === 'string') return v;
  if (v && typeof v === 'object' && '#text' in v) return String(v['#text']);
  return '';
};
const stripHtml = (s: string) =>
  s
    .replace(/<[^>]*>/g, ' ')
    .replace(/&(?:nbsp|#160);/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

/** RSS 2.0 / RSS 1.0 (RDF) / Atom をまとめて扱う */
export function parseFeed(xml: string, source: string, now = new Date()): Trend[] {
  const doc = parser.parse(xml) as Record<string, any>;
  const items = asArray<any>(doc.rss?.channel?.item ?? doc['rdf:RDF']?.item ?? doc.feed?.entry);
  const out: Trend[] = [];
  for (const it of items) {
    const title = stripHtml(asText(it.title));
    const link =
      asText(it.link) || asArray<any>(it.link).find((l) => l?.['@rel'] !== 'self')?.['@href'] || it['@rdf:about'] || '';
    if (!title || !/^https?:\/\//.test(link)) continue;
    const date = new Date(asText(it.pubDate) || asText(it['dc:date']) || asText(it.updated) || asText(it.published));
    const valid = !Number.isNaN(date.getTime());
    if (valid && now.getTime() - date.getTime() > MAX_AGE_HOURS * 3_600_000) continue;
    out.push({
      id: trendId(link),
      kind: 'news',
      source,
      title: truncate(title, 100),
      summary: truncate(stripHtml(asText(it.description) || asText(it.summary)), 160),
      url: link,
      publishedAt: valid ? date.toISOString() : null,
    });
  }
  return out;
}

interface RakutenItem {
  itemName: string;
  itemPrice: number;
  itemUrl: string;
  shopName: string;
  pointRate?: number;
  reviewCount?: number;
}

async function fetchRakuten(cfg: Config, keyword: string): Promise<Trend[]> {
  const url = new URL('/ichibams/api/IchibaItem/Search/20260401', cfg.RAKUTEN_BASE_URL);
  url.search = new URLSearchParams({
    format: 'json',
    formatVersion: '2',
    applicationId: cfg.RAKUTEN_APPLICATION_ID!,
    keyword,
    hits: '10',
    sort: '-reviewCount',
    availability: '1',
  }).toString();
  // 2026年の新APIは accessKey と、アプリに登録したサイトの Referer が必須
  const data = await requestJson<{ Items?: RakutenItem[]; items?: RakutenItem[] }>(url, {
    service: '楽天',
    retries: 1,
    headers: { accessKey: cfg.RAKUTEN_ACCESS_KEY!, Referer: cfg.RAKUTEN_REFERER! },
  });
  return (data.Items ?? data.items ?? [])
    .filter((i) => (i.pointRate ?? 1) >= 5 || (i.reviewCount ?? 0) >= 500)
    .slice(0, 5)
    .map((i) => ({
      id: trendId(i.itemUrl),
      kind: 'sale' as const,
      source: `楽天市場「${keyword}」`,
      title: truncate(i.itemName, 100),
      summary: `価格${i.itemPrice.toLocaleString('ja-JP')}円 / ポイント${i.pointRate ?? 1}倍 / レビュー${i.reviewCount ?? 0}件`,
      url: i.itemUrl,
      publishedAt: null,
    }));
}

/** トレンドは補助情報。取得元が落ちていても投稿自体は止めない */
export async function collectTrends(cfg: Config): Promise<Trend[]> {
  const sources = SourcesSchema.parse(JSON.parse(await readFile(path.join(ROOT, 'config', 'sources.json'), 'utf8')));
  const jobs: { name: string; run: () => Promise<Trend[]> }[] = sources.rss.map((s) => ({
    name: s.name,
    run: async () => {
      const res = await request(s.url, { service: s.name, retries: 1, timeoutMs: 15_000, headers: { 'user-agent': 'feed-reader/1.0' } });
      return parseFeed(await res.text(), s.name);
    },
  }));
  if (cfg.RAKUTEN_APPLICATION_ID && cfg.RAKUTEN_ACCESS_KEY && cfg.RAKUTEN_REFERER) {
    for (const r of sources.rakuten) jobs.push({ name: `楽天:${r.keyword}`, run: () => fetchRakuten(cfg, r.keyword) });
  }
  const settled = await Promise.allSettled(jobs.map((j) => j.run()));
  const seen = new Map<string, Trend>();
  settled.forEach((r, i) => {
    if (r.status === 'rejected') log.warn(`トレンド取得に失敗（続行します）: ${jobs[i]!.name}: ${errorMessage(r.reason)}`);
    else for (const t of r.value) seen.set(t.id, t);
  });
  log.info(`トレンド ${seen.size} 件を取得`);
  return [...seen.values()];
}
