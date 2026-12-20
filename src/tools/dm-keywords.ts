/** offers.json の commentDm を、DM返信Workerが読むキーワード表に変換する */
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadOffers } from '../collectors/offers.ts';
import { ROOT, loadConfig } from '../config.ts';
import { ConfigError, errorMessage } from '../lib/errors.ts';
import type { Offer } from '../types.ts';

const OUT = path.join('workers', 'ig-dm-responder', 'keywords.json');

export function dmRules(offers: Offer[]): { offerId: string; keyword: string; text: string }[] {
  return offers.flatMap((o) => {
    // 投稿を止めた案件でも提携が続くなら、過去の投稿へのコメントに返せるよう active のままにしておく
    if (o.status !== 'active' || !o.commentDm || !o.affiliateUrl) return [];
    const text = `【PR・自動送信】\nコメントありがとうございます。「${o.name}」のリンクです。\n${o.affiliateUrl}\n\nアフィリエイト広告を含みます。価格や条件はリンク先で確認してください。`;
    const bytes = Buffer.byteLength(text);
    if (bytes > 1000) throw new ConfigError(`${o.id} のDMが${bytes}バイトです。Instagramの上限は1000バイトなので、案件名かURLを短くしてください`);
    return [{ offerId: o.id, keyword: o.commentDm.keyword, text }];
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try {
    const rules = dmRules((await loadOffers(loadConfig())).offers);
    if (rules.length === 0) throw new ConfigError('commentDm を設定した active の案件がありません');
    await writeFile(path.join(ROOT, OUT), `${JSON.stringify(rules, null, 2)}\n`);
    console.log(`${rules.length}件を書き出しました: ${OUT}\n${rules.map((r) => `- ${r.keyword} → ${r.offerId}`).join('\n')}`);
  } catch (e) {
    console.error(errorMessage(e));
    process.exitCode = 1;
  }
}
