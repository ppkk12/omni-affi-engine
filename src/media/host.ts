import { copyFile, mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ROOT, pagesBaseUrl, type Config } from '../config.ts';
import { ConfigError, errorMessage } from '../lib/errors.ts';
import { exec } from '../lib/exec.ts';
import { sleep } from '../lib/http.ts';
import { log } from '../lib/log.ts';
import { escapeHtml } from '../lib/text.ts';
import type { MediaManifest } from '../types.ts';
import type { BuiltMedia } from './build.ts';

const BRANCH = 'gh-pages';

function gitEnv(cfg: Config): Record<string, string> {
  const env: Record<string, string> = { GIT_TERMINAL_PROMPT: '0' };
  if (cfg.GITHUB_TOKEN) {
    // URLやコマンド引数に入れるとログやプロセス一覧に残るので、環境変数経由で渡す
    env.GIT_CONFIG_COUNT = '1';
    env.GIT_CONFIG_KEY_0 = 'http.https://github.com/.extraheader';
    env.GIT_CONFIG_VALUE_0 = `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${cfg.GITHUB_TOKEN}`).toString('base64')}`;
  }
  return env;
}

/**
 * gh-pages を「常に1コミットだけ」のブランチとして更新する。
 * 普通に消してコミットすると、動画が履歴に残り続けてリポジトリが肥大化するため。
 * keep に含まれない media/<id> は削除される。
 */
async function updatePages(cfg: Config, keep: Set<string>, write?: (mediaDir: string) => Promise<void>): Promise<boolean> {
  const remote = cfg.PAGES_REMOTE_URL ?? (cfg.GITHUB_REPOSITORY ? `https://github.com/${cfg.GITHUB_REPOSITORY}.git` : null);
  if (!remote) throw new ConfigError('GITHUB_REPOSITORY か PAGES_REMOTE_URL が必要です');
  const dir = await mkdtemp(path.join(tmpdir(), 'omni-pages-'));
  const env = gitEnv(cfg);
  const git = (...args: string[]) => exec('git', args, { cwd: dir, env });
  try {
    await git('init', '-q');
    await git('remote', 'add', 'origin', remote);
    const head = (await git('ls-remote', 'origin', `refs/heads/${BRANCH}`)).split(/\s/)[0] ?? '';
    if (head) {
      await git('fetch', '-q', '--depth=1', 'origin', BRANCH);
      await git('checkout', '-q', 'FETCH_HEAD');
    }
    await git('checkout', '-q', '--orphan', 'next');
    const media = path.join(dir, 'media');
    await mkdir(media, { recursive: true });
    const stale = (await readdir(media)).filter((id) => !keep.has(id));
    for (const id of stale) await rm(path.join(media, id), { recursive: true, force: true });
    if (!write && stale.length === 0) return false;
    await write?.(media);
    await writeFile(path.join(dir, '.nojekyll'), '');
    // Google の本番公開に必要なホームページとプライバシーポリシー。毎回上書きし、消えないようにする
    const site = path.join(ROOT, 'assets', 'site');
    for (const f of await readdir(site)) await copyFile(path.join(site, f), path.join(dir, f));
    await git('add', '-A');
    await git('-c', 'user.name=omni-affi-bot', '-c', 'user.email=omni-affi-bot@users.noreply.github.com', 'commit', '-q', '-m', 'media');
    // 取得後に他の誰かが更新していたら失敗する強制プッシュ。対象は生成物専用の gh-pages だけ
    await git('push', '-q', `--force-with-lease=refs/heads/${BRANCH}:${head}`, 'origin', `HEAD:refs/heads/${BRANCH}`);
    if (stale.length > 0) log.info(`古いメディアを削除: ${stale.join(', ')}`);
    return true;
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/** Instagram が取りに来る前に、Pages への反映が終わっていることを確かめる */
export async function waitForUrl(cfg: Config, url: string, size: number): Promise<void> {
  const deadline = Date.now() + cfg.PAGES_TIMEOUT_SEC * 1000;
  for (;;) {
    let state: string;
    try {
      const res = await fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(15_000), headers: { 'accept-encoding': 'identity' } });
      const len = Number(res.headers.get('content-length'));
      if (res.ok && len === size) return;
      state = `HTTP ${res.status} / ${len} bytes`;
    } catch (e) {
      state = errorMessage(e);
    }
    if (Date.now() > deadline) {
      throw new ConfigError(`GitHub Pages に反映されません (${state}): ${url}\nリポジトリの Settings → Pages で、ソースが「Deploy from a branch / gh-pages / (root)」か確認してください`);
    }
    await sleep(cfg.POLL_INTERVAL_SEC * 1000);
  }
}

export async function hostMedia(cfg: Config, id: string, media: BuiltMedia, caption: string, keep: string[]): Promise<MediaManifest> {
  const files = [...media.carousel, media.video, ...(media.videoInstagram ? [media.videoInstagram] : []), media.cover];
  await updatePages(cfg, new Set([...keep, id]), async (root) => {
    const dir = path.join(root, id);
    await mkdir(dir, { recursive: true });
    for (const f of files) await copyFile(f, path.join(dir, path.basename(f)));
    await writeFile(path.join(dir, 'index.html'), sharePage(path.basename(media.video), media.carousel.map((f) => path.basename(f)), caption));
  });
  const baseUrl = `${pagesBaseUrl(cfg)}/media/${id}`;
  log.info('GitHub Pages への反映を待っています');
  for (const f of files) await waitForUrl(cfg, `${baseUrl}/${path.basename(f)}`, (await stat(f)).size);
  return {
    baseUrl,
    carousel: media.carousel.map((f) => `${baseUrl}/${path.basename(f)}`),
    video: `${baseUrl}/${path.basename(media.video)}`,
    cover: `${baseUrl}/${path.basename(media.cover)}`,
    durationSec: media.probe.durationSec,
    ...(media.videoInstagram ? { videoInstagram: `${baseUrl}/${path.basename(media.videoInstagram)}` } : {}),
    ...(media.credit ? { credit: media.credit } : {}),
  };
}

export const pruneMedia = (cfg: Config, keep: string[]): Promise<boolean> => updatePages(cfg, new Set(keep));

/** スマホで開くと、共有シートから動画をTikTokに直接渡せる確認ページ */
export function sharePage(video: string, images: string[], caption: string): string {
  return `<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>投稿プレビュー</title>
<style>:root{color-scheme:light dark}body{font:16px/1.7 system-ui,sans-serif;max-width:560px;margin:0 auto;padding:20px 16px 48px}video{width:100%;max-height:70vh;background:#000;border-radius:12px}.go{display:block;width:100%;min-height:56px;margin:16px 0 8px;border:0;border-radius:12px;background:#111;color:#fff;font:700 17px system-ui}.go:disabled{opacity:.5}@media(prefers-color-scheme:dark){.go{background:#fff;color:#111}}textarea{width:100%;height:220px;margin-top:16px;padding:12px;border-radius:12px;font:inherit}.row{display:flex;gap:8px;overflow-x:auto;margin-top:24px}.row img{height:260px;border-radius:8px}</style></head>
<body><video src="${escapeHtml(video)}" controls playsinline preload="metadata"></video>
<button class="go" id="go" disabled>動画を準備中…</button><p id="msg" role="status"></p><a href="${escapeHtml(video)}" download>動画を保存する</a>
<textarea id="cap" readonly aria-label="キャプション">${escapeHtml(caption)}</textarea>
<div class="row">${images.map((i, n) => `<img src="${escapeHtml(i)}" alt="スライド${n + 1}枚目" loading="lazy">`).join('')}</div>
<script>
const go=document.getElementById('go'),msg=document.getElementById('msg'),cap=document.getElementById('cap');let file;
// 共有は「タップ直後」でないとブラウザに拒否されるため、動画は先に読み込んでおく
fetch(${JSON.stringify(video)}).then(r=>r.blob()).then(b=>{file=new File([b],'short.mp4',{type:'video/mp4'});const ok=navigator.canShare&&navigator.canShare({files:[file]});go.disabled=false;go.textContent=ok?'TikTokに送る':'キャプションをコピー';go.dataset.share=ok?'1':''}).catch(()=>{go.textContent='読み込みに失敗しました。再読み込みしてください'});
go.onclick=()=>{navigator.clipboard.writeText(cap.value).then(()=>{msg.textContent='キャプションをコピーしました'},()=>{cap.select();msg.textContent='下の文章を長押しでコピーしてください'});if(go.dataset.share)navigator.share({files:[file]}).catch(()=>{})};
</script></body></html>`;
}
