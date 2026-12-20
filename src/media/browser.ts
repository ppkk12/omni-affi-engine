import path from 'node:path';
import { chromium, type Browser } from 'playwright';
import { QualityError } from '../lib/errors.ts';
import { mapLimit } from '../lib/exec.ts';
import { log } from '../lib/log.ts';
import { FONT_DIR, ORIGIN } from './templates.ts';

export interface Shot {
  html: string;
  file: string;
  width: number;
  height: number;
  /** 2 にすると2倍の解像度で出力する（Ken Burns の拡大で文字がぼけないように） */
  scale?: number;
  transparent?: boolean;
  /** HTMLから /asset/<名前> で参照できるローカル画像 */
  assets?: Record<string, string>;
}

export interface QaReport {
  file: string;
  /** 採用した文字倍率。1.15 が既定で、はみ出すほど小さくなる */
  fontScale: number;
}

/**
 * 枠からのはみ出しを検査し、収まるまで文字を縮める。ブラウザ内で実行される。
 * scrollHeight だけだと中央寄せで上側にはみ出した分を見落とすので、文字の実座標も確認する。
 */
const FIT_SCRIPT = `(async () => {
  await document.fonts.ready;
  const box = document.querySelector('.fit');
  const check = () => {
    if (box.scrollHeight > box.clientHeight + 1) return '高さ ' + box.scrollHeight + ' > ' + box.clientHeight;
    if (box.scrollWidth > box.clientWidth + 1) return '幅 ' + box.scrollWidth + ' > ' + box.clientWidth;
    for (const root of [box, document.querySelector('.panel')]) {
      if (!root) continue;
      const o = root.getBoundingClientRect();
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) {
        const range = document.createRange();
        range.selectNodeContents(walker.currentNode);
        for (const r of range.getClientRects()) {
          if (r.width > 0 && (r.top < o.top - 1 || r.bottom > o.bottom + 1 || r.left < o.left - 1 || r.right > o.right + 1)) {
            return '枠外の文字「' + walker.currentNode.textContent.slice(0, 12) + '」';
          }
        }
      }
    }
    for (const cell of box.querySelectorAll('td, th')) if (cell.scrollWidth > cell.clientWidth + 1) return '表のセルからはみ出し';
    return '';
  };
  let scale = 1.15;
  let problem = check();
  while (problem && scale > 0.5) {
    scale = Math.round((scale - 0.03) * 100) / 100;
    document.documentElement.style.setProperty('--s', String(scale));
    problem = check();
  }
  return { ok: !problem, scale, problem };
})()`;

export async function withBrowser<T>(fn: (b: Browser) => Promise<T>): Promise<T> {
  const browser = await chromium.launch();
  try {
    return await fn(browser);
  } finally {
    await browser.close();
  }
}

export async function renderShots(browser: Browser, shots: Shot[]): Promise<QaReport[]> {
  return mapLimit(shots, 4, async (shot) => {
    const ctx = await browser.newContext({ viewport: { width: shot.width, height: shot.height }, deviceScaleFactor: shot.scale ?? 1 });
    try {
      // file:// はWindowsの260字制限に当たるため、仮想オリジンへの通信をNode側で応答する。外部への通信は発生しない
      await ctx.route('**/*', async (route) => {
        const url = new URL(route.request().url());
        if (url.origin !== ORIGIN) return route.abort();
        if (url.pathname === '/') return route.fulfill({ contentType: 'text/html; charset=utf-8', body: shot.html });
        const asset = shot.assets?.[url.pathname.replace('/asset/', '')];
        if (asset) return route.fulfill({ path: asset });
        // 応答しないと読み込み待ちのまま止まるので、必ず失敗として返す
        if (url.pathname.startsWith('/asset/')) return route.abort();
        const file = path.join(FONT_DIR, path.normalize(url.pathname.replace(/^\/font\//, '/')));
        return file.startsWith(FONT_DIR) ? route.fulfill({ path: file }) : route.abort();
      });
      const page = await ctx.newPage();
      await page.goto(`${ORIGIN}/`, { waitUntil: 'load' });
      const faces = await page.evaluate(
        `document.fonts.load("900 40px 'Noto Sans JP Variable'", document.body.innerText).then((f) => f.length)`,
      );
      if (!faces) throw new Error('Noto Sans JP を読み込めませんでした。npm ci を実行してください');
      const broken = await page.evaluate(`[...document.images].filter((i) => !i.naturalWidth).length`);
      if (broken) throw new Error(`画像を読み込めません: ${path.basename(shot.file)}`);
      const r = (await page.evaluate(FIT_SCRIPT)) as { ok: boolean; scale: number; problem: string };
      const name = path.basename(shot.file);
      if (!r.ok) throw new QualityError(`Visual QA 不合格 ${name}: ${r.problem}`);
      if (r.scale < 1.15) log.info(`Visual QA ${name}: 文字を ${Math.round((r.scale / 1.15) * 100)}% に縮小`);
      await page.screenshot({
        path: shot.file,
        omitBackground: shot.transparent ?? false,
        // Instagram の API は JPEG しか受け付けない
        ...(shot.file.endsWith('.jpg') ? { type: 'jpeg' as const, quality: 93 } : { type: 'png' as const }),
      });
      return { file: shot.file, fontScale: r.scale };
    } finally {
      await ctx.close();
    }
  });
}
