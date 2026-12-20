import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { analyze } from './analytics/collect.ts';
import { loadOffers } from './collectors/offers.ts';
import { ROOT, forSlot, loadConfig, loadEnvFile, missingKeys, type Config } from './config.ts';
import { instagramCaption } from './generator/caption.ts';
import { Gemini } from './generator/gemini.ts';
import { lintContent, scoreOf } from './generator/rules.ts';
import { ApiError, KillSwitchActiveError, QualityError, errorMessage } from './lib/errors.ts';
import { exec } from './lib/exec.ts';
import { log } from './lib/log.ts';
import { Store } from './lib/state.ts';
import { expireDrafts, refreshInstagramToken } from './maintenance.ts';
import { buildMedia } from './media/build.ts';
import { pruneMedia } from './media/host.ts';
import { captureOffer, runPipeline } from './pipeline.ts';
import { Discord } from './posters/discord.ts';
import { Instagram } from './posters/instagram.ts';
import { trip } from './posters/killswitch.ts';
import { YouTube } from './posters/youtube.ts';
import { publishDraft } from './publish.ts';
import { waitForSlot } from './slot.ts';
import { ContentSchema } from './types.ts';
import { z } from 'zod';

const HELP = `使い方: npm run cli -- <command>

  run            ネタ選び → 生成 → MODE に応じて承認待ち or 自動投稿
  run --dry      生成だけ行い out/ に保存（投稿も履歴の更新もしない）
  preview [名前] APIキーなしで見本の画像と動画を作る（saving = 集客系 / ai = 収益系）
                 --url https://... で、任意のページの実画面を差し込んで試せる
  publish --id X 承認済みの下書きを投稿
  reject  --id X 下書きを却下
  resume         Kill Switch を解除
  analyze        投稿後48〜72時間の反応を集め、勝ちネタの続編をキューに積む
  maintain       トークン延長・古いメディアの削除
  doctor         設定と接続を確認`;

async function doctor(cfg: Config): Promise<boolean> {
  const checks: [string, () => Promise<unknown>][] = [
    ['ffmpeg', () => exec(cfg.FFMPEG_BIN, ['-version'])],
    ['edge-tts', () => exec(cfg.PYTHON_BIN, ['-c', 'import edge_tts'])],
    ['offers.json', async () => {
      const active = (await loadOffers(cfg)).offers.filter((o) => o.status === 'active').length;
      if (active === 0) throw new Error('status: "active" の案件がありません');
    }],
  ];
  if (cfg.GEMINI_API_KEY) checks.push(['Gemini', () => new Gemini(cfg).json(z.object({ ok: z.boolean() }), '{"ok": true} を返してください')]);
  if (cfg.IG_ACCESS_TOKEN && cfg.IG_USER_ID) checks.push(['Instagram', () => new Instagram(cfg).whoami()]);
  if (cfg.YT_REFRESH_TOKEN && cfg.YT_CLIENT_ID && cfg.YT_CLIENT_SECRET) checks.push(['YouTube', () => new YouTube(cfg).verify()]);
  if (cfg.DISCORD_WEBHOOK_URL) checks.push(['Discord', () => new Discord(cfg).verify()]);
  let ok = true;
  for (const [name, run] of checks) {
    try {
      await run();
      console.log(`OK  ${name}`);
    } catch (e) {
      ok = false;
      console.log(`NG  ${name}: ${errorMessage(e)}`);
    }
  }
  const missing = [...new Set([...missingKeys(cfg, 'generate'), ...missingKeys(cfg, 'publish')])];
  if (missing.length > 0) {
    ok = false;
    console.log(`未設定: ${missing.join(', ')}`);
  }
  return ok;
}

/** 見本の案件は架空なので、実画面の代わりに手元のデモページを撮影する */
async function captureDemo(cfg: Config, name: string, id: string): ReturnType<typeof captureOffer> {
  const file = path.join(ROOT, 'config', 'preview', 'site', `${name}.html`);
  if (!existsSync(file)) return null;
  const html = await readFile(file);
  const server = createServer((_, res) => res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(html));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  try {
    const c = await captureOffer(cfg, id, `http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
    return c && { ...c, host: 'デモページ' };
  } finally {
    server.close();
    server.closeAllConnections();
  }
}

async function preview(cfg: Config, name: string, url?: string): Promise<void> {
  if (!/^[a-z]+$/.test(name)) throw new Error(`見本の名前が不正です: ${name}`);
  const sample = JSON.parse(await readFile(path.join(ROOT, 'config', 'preview', `${name}.json`), 'utf8')) as { offerId: string; content: unknown };
  const book = await loadOffers({ OFFERS_JSON: undefined });
  const offer = book.offers.find((o) => o.id === sample.offerId);
  if (!offer) throw new Error(`見本の案件がありません: ${sample.offerId}`);
  const cat = book.categories[offer.category]!;
  const id = `preview-${name}`;
  const capture = url ? await captureOffer(cfg, id, url) : await captureDemo(cfg, name, id);
  const content = ContentSchema.parse(sample.content);
  const issues = lintContent(content, offer, null, cat.pharmaRules);
  for (const i of issues) console.log(`- ${i.where}: ${i.message}`);
  const { media } = await buildMedia(cfg, { id, content, offer, cat, capture });
  console.log(`検閲スコア(機械ルールのみ): ${scoreOf(issues)}点\n\n${instagramCaption(cfg, content, offer)}\n\n出力先: ${path.relative(process.cwd(), media.dir)}`);
}

async function main(): Promise<number> {
  loadEnvFile();
  const { positionals, values } = parseArgs({ allowPositionals: true, options: { id: { type: 'string' }, dry: { type: 'boolean', default: false }, url: { type: 'string' } } });
  const [command, arg] = positionals;
  if (!command || command === 'help') {
    console.log(HELP);
    return 0;
  }
  const cfg = loadConfig();
  const store = new Store(cfg);
  const discord = new Discord(cfg);
  const needId = (): string => {
    if (!values.id) throw new Error('--id が必要です');
    return values.id;
  };
  const dry = values.dry || command === 'preview' || command === 'doctor';

  try {
    switch (command) {
      case 'run': {
        const slotCfg = forSlot(cfg);
        if (!slotCfg) {
          log.info('この枠で使う投稿先が CHANNELS にないため、何もしません');
          return 0;
        }
        const r = await runPipeline(slotCfg, store, { dry: values.dry });
        if (values.dry) console.log(`${JSON.stringify(r.content, null, 2)}\n\n出力先: ${path.relative(process.cwd(), r.media.dir)}`);
        return r.entry?.status === 'partial' ? 1 : 0;
      }
      case 'preview':
        await preview(cfg, arg ?? 'saving', values.url);
        return 0;
      case 'publish': {
        const id = needId();
        await waitForSlot((await store.history()).find((h) => h.id === id)?.slot);
        const entry = await publishDraft(cfg, store, await loadOffers(cfg), id);
        return entry.status === 'published' ? 0 : 1;
      }
      case 'reject': {
        const entry = (await store.history()).find((h) => h.id === needId());
        if (entry?.status !== 'pending') throw new Error(`承認待ちの下書きではありません: ${values.id}`);
        await store.upsertHistory({ ...entry, status: 'rejected' });
        await discord.notice('却下しました', `\`${entry.id}\` ${entry.hook}`);
        return 0;
      }
      case 'resume':
        await store.saveKill({ active: false });
        await discord.notice('Kill Switch を解除しました', '次回の定期実行から再開します。');
        return 0;
      case 'maintain':
        await pruneMedia(cfg, await expireDrafts(cfg, store));
        await refreshInstagramToken(cfg);
        return 0;
      case 'analyze':
        await analyze(cfg, store);
        return 0;
      case 'doctor':
        return (await doctor(cfg)) ? 0 : 1;
      default:
        console.error(`不明なコマンド: ${command}\n\n${HELP}`);
        return 1;
    }
  } catch (e) {
    log.error(errorMessage(e));
    if (dry) return 1;
    if (e instanceof KillSwitchActiveError) return 2;
    if (e instanceof QualityError) {
      // 基準未達で投稿しないのは正常な結果。ワークフローは失敗扱いにしない
      await discord.notice('今回は投稿を見送りました', errorMessage(e));
      return 0;
    }
    if (e instanceof ApiError && e.fatal) {
      await trip(store, discord, e);
      return 2;
    }
    await discord.alert(`${command} が失敗しました`, errorMessage(e));
    return 1;
  }
}

process.exitCode = await main().catch((e) => {
  log.error(errorMessage(e));
  return 1;
});
