import { stat } from 'node:fs/promises';
import type { Browser } from 'playwright';
import { errorMessage } from '../lib/errors.ts';
import { log } from '../lib/log.ts';

/** モックアップ枠の中身。横幅を狭くして、スマホの画面でも文字が読める大きさで写す */
export const CAPTURE = { width: 640, height: 560, scale: 2 } as const;
const TOTAL_TIMEOUT_MS = 30_000;

export interface Capture {
  file: string;
  host: string;
  /** 例: 2026年12月20日 */
  date: string;
}

/**
 * Cookieバナーやポップアップを取り除く。
 * 「同意する」を代わりに押すことはせず、画面から隠すだけにする。
 */
const CLEANUP_SCRIPT = `(() => {
  const known = '#onetrust-consent-sdk,#CybotCookiebotDialog,#usercentrics-root,#didomi-host,.fc-consent-root,#truste-consent-track,.qc-cmp2-container,#cookie-law-info-bar,.cc-window,#hs-eu-cookie-confirmation,#intercom-container,.intercom-lightweight-app,#drift-widget-container,[id^="karte-"],[class^="karte-"]';
  let removed = 0;
  const drop = (el) => { el.style.setProperty('display', 'none', 'important'); removed++; };
  document.querySelectorAll(known).forEach(drop);
  document.querySelectorAll('dialog[open],[aria-modal="true"],[role="dialog"],[role="alertdialog"]').forEach(drop);
  const word = /cookie|consent|gdpr|popup|pop-up|modal|overlay|newsletter|chat-?widget|floating|interstitial/i;
  const vw = innerWidth, vh = innerHeight;
  for (const el of document.body.querySelectorAll('*')) {
    const s = getComputedStyle(el);
    if ((s.position !== 'fixed' && s.position !== 'sticky') || s.display === 'none') continue;
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) continue;
    const label = el.id + ' ' + (el.getAttribute('class') || '') + ' ' + (el.getAttribute('aria-label') || '');
    const text = (el.textContent || '').slice(0, 400);
    const covers = (r.width * r.height) / (vw * vh) > 0.3;
    const bottom = s.position === 'fixed' && r.top > vh * 0.5;
    // 上部の細いヘッダーは、サイトの見た目として残す
    if (word.test(label) || covers || bottom || /cookie|クッキー/i.test(text)) drop(el);
  }
  document.documentElement.style.setProperty('overflow', 'auto', 'important');
  document.body.style.setProperty('overflow', 'auto', 'important');
  scrollTo(0, 0);
  return removed;
})()`;

const BLOCKED = /access denied|just a moment|attention required|are you (a )?(human|robot)|captcha|verify you are human|403 forbidden|404 not found|ページが見つかりません|アクセスが(拒否|制限)|メンテナンス中/i;

/**
 * 公式ページの画面を撮る。失敗しても例外は投げず null を返し、呼び出し側は従来のスライドを使う。
 * ボット対策で拒否された場合は、回避しようとせずにあきらめる。
 */
export async function capturePage(browser: Browser, url: string, file: string, timeoutMs = TOTAL_TIMEOUT_MS): Promise<Capture | null> {
  const ctx = await browser.newContext({
    viewport: { width: CAPTURE.width, height: CAPTURE.height },
    deviceScaleFactor: CAPTURE.scale,
    locale: 'ja-JP',
    timezoneId: 'Asia/Tokyo',
    reducedMotion: 'reduce',
    acceptDownloads: false,
  });
  let timer: NodeJS.Timeout | undefined;
  try {
    const shoot = async (): Promise<Capture> => {
      const page = await ctx.newPage();
      page.on('dialog', (d) => void d.dismiss().catch(() => {}));
      const res = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
      if (!res || !res.ok()) throw new Error(`HTTP ${res?.status() ?? '応答なし'}`);
      // 通信が止まらないサイトも多いので、落ち着くのを待つのは最大6秒まで
      await page.waitForLoadState('networkidle', { timeout: 6_000 }).catch(() => {});
      await page.evaluate(CLEANUP_SCRIPT);
      // 遅れて出てくるバナーのために、もう一度だけ取り除く
      await page.waitForTimeout(1_200);
      await page.evaluate(CLEANUP_SCRIPT);
      const text = `${await page.title()}\n${await page.evaluate('document.body.innerText.slice(0, 3000)')}`;
      if (BLOCKED.test(text.slice(0, 600))) throw new Error('アクセスが拒否されたか、ページがありません');
      if (text.replace(/\s/g, '').length < 20) throw new Error('ページに内容がありません');
      await page.screenshot({ path: file, type: 'jpeg', quality: 90 });
      // 単色に近い画面は、読み込み途中か真っ白なページ
      if ((await stat(file)).size < 12_000) throw new Error('ほぼ空白の画面でした');
      const date = new Intl.DateTimeFormat('ja-JP', { timeZone: 'Asia/Tokyo', year: 'numeric', month: 'long', day: 'numeric' }).format(new Date());
      return { file, host: new URL(page.url()).hostname.replace(/^www\./, ''), date };
    };
    const limit = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${timeoutMs / 1000}秒以内に表示できませんでした`)), timeoutMs);
    });
    const shot = shoot();
    shot.catch(() => {}); // 時間切れのあとに失敗しても、未処理の例外にしない
    const result = await Promise.race([shot, limit]);
    log.info(`実画面を撮影: ${result.host}`);
    return result;
  } catch (e) {
    log.warn(`実画面を撮影できないため、通常のスライドで続けます: ${errorMessage(e).split('\n')[0]}`);
    return null;
  } finally {
    clearTimeout(timer);
    await ctx.close().catch(() => {});
  }
}
