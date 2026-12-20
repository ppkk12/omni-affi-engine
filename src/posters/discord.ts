import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { Config } from '../config.ts';
import { errorMessage } from '../lib/errors.ts';
import { request, sleep } from '../lib/http.ts';
import { log, redact } from '../lib/log.ts';
import { truncate } from '../lib/text.ts';
import { ApiError } from '../lib/errors.ts';
import { SLOTS, type Channel, type ChannelResult, type Draft, type HistoryEntry, type Offer } from '../types.ts';

export const CHANNEL_LABEL: Record<Channel, string> = {
  instagram_carousel: 'Instagram カルーセル',
  instagram_reel: 'Instagram Reels',
  youtube_short: 'YouTube Shorts',
  tiktok_notice: 'TikTok用の通知',
};
const COLOR = { ok: 0x2fbf71, wait: 0xf2b134, bad: 0xe5484d };

interface Message {
  content?: string;
  embeds?: { title?: string; description?: string; url?: string; color?: number; fields?: { name: string; value: string; inline?: boolean }[] }[];
}

export class Discord {
  private readonly cfg: Config;
  constructor(cfg: Config) {
    this.cfg = cfg;
  }

  private async send(msg: Message, files: string[] = []): Promise<void> {
    if (!this.cfg.DISCORD_WEBHOOK_URL) {
      log.info(`(Discord未設定) ${msg.content ?? msg.embeds?.[0]?.title ?? ''}`);
      return;
    }
    const payload = JSON.parse(redact(JSON.stringify({ ...msg, allowed_mentions: { parse: [] } }))) as unknown;
    const build = async () => {
      const form = new FormData();
      form.set('payload_json', JSON.stringify(payload));
      for (const [i, f] of files.entries()) form.set(`files[${i}]`, new Blob([await readFile(f)]), path.basename(f));
      return form;
    };
    for (let attempt = 0; ; attempt++) {
      try {
        await request(this.cfg.DISCORD_WEBHOOK_URL, { service: 'Discord', method: 'POST', body: await build(), retries: 2, timeoutMs: 60_000 });
        return;
      } catch (e) {
        if (e instanceof ApiError && e.kind === 'rate' && attempt < 2) {
          await sleep((e.retryAfterSec ?? 5) * 1000);
          continue;
        }
        throw e;
      }
    }
  }

  /** 通知の失敗で、投稿済みの記録まで失わないようにする */
  private async trySend(msg: Message): Promise<void> {
    await this.send(msg).catch((e) => log.error(`Discord通知に失敗: ${errorMessage(e)}`));
  }

  async preview(draft: Draft, entry: HistoryEntry, offer: Offer, caption: string, images: string[]): Promise<void> {
    const repo = this.cfg.GITHUB_REPOSITORY;
    const approve = repo ? `https://github.com/${repo}/actions/workflows/publish.yml` : null;
    await this.send(
      {
        content: `🟡 **承認待ち** \`${draft.id}\``,
        embeds: [
          {
            title: truncate(entry.hook, 200),
            color: COLOR.wait,
            description: truncate(caption, 1500),
            fields: [
              { name: '投稿先', value: `${(entry.targets ?? this.cfg.CHANNELS).map((c) => CHANNEL_LABEL[c]).join(' / ')}${entry.slot ? `（${SLOTS[entry.slot].label}）` : ''}`, inline: false },
              { name: offer.affiliateUrl ? '案件（広告）' : 'ネタ（広告なし）', value: offer.name, inline: true },
              { name: '検閲スコア', value: `${entry.score}点`, inline: true },
              { name: '動画', value: `[${draft.media.durationSec.toFixed(0)}秒の完成動画を見る](${draft.media.baseUrl}/)`, inline: true },
              {
                name: '承認のしかた',
                value: approve
                  ? `[承認ページ](${approve})の「Run workflow」で ID \`${draft.id}\` を入れて実行。${entry.slot ? `${SLOTS[entry.slot].label}より前に承認すると時刻まで待って投稿し、過ぎていればすぐ投稿します。` : ''}action を reject にすると却下。${this.cfg.MEDIA_RETENTION_DAYS}日で期限切れになります`
                  : `npm run cli -- publish --id ${draft.id}`,
              },
            ],
          },
        ],
      },
      images.slice(0, 10),
    );
  }

  async tiktok(draft: Draft, caption: string): Promise<void> {
    await this.send({
      content: `🎵 **TikTok用の動画ができました**\nスマホで開いて「TikTokに送る」を押すと、キャプションがコピーされて共有画面が開きます。\n${draft.media.baseUrl}/\n投稿時に「コンテンツの開示 → ブランドコンテンツ」をオンにしてください。\n\`\`\`\n${truncate(caption.replace(/```/g, ''), 1400)}\n\`\`\``,
    });
  }

  async report(entry: HistoryEntry): Promise<void> {
    const results = Object.entries(entry.channels) as [Channel, ChannelResult][];
    const ok = results.every(([, r]) => r.status === 'done');
    await this.trySend({
      embeds: [
        {
          title: `${ok ? '✅ 投稿完了' : '⚠️ 一部失敗'}: ${truncate(entry.hook, 180)}`,
          color: ok ? COLOR.ok : COLOR.bad,
          description: `\`${entry.id}\``,
          fields: results.map(([c, r]) => ({ name: CHANNEL_LABEL[c], value: truncate(r.status === 'done' ? (r.url ?? '完了') : `${r.status}: ${r.error ?? '不明'}`, 1000) })),
        },
      ],
    });
  }

  alert = (title: string, detail: string): Promise<void> =>
    this.trySend({ embeds: [{ title: `🚨 ${truncate(title, 200)}`, color: COLOR.bad, description: truncate(detail, 3500) }] });

  notice = (title: string, detail: string): Promise<void> =>
    this.trySend({ embeds: [{ title: truncate(title, 240), color: COLOR.wait, description: truncate(detail, 3500) }] });

  async verify(): Promise<void> {
    await request(this.cfg.DISCORD_WEBHOOK_URL!, { service: 'Discord', retries: 1 });
  }
}
