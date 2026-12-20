import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { ROOT } from '../config.ts';
import { escapeHtml as e } from '../lib/text.ts';
import type { Category, Content, Line, Visual } from '../types.ts';

const CSS = readFileSync(path.join(ROOT, 'templates', 'slides.css'), 'utf8');
/** レンダリング専用の仮想オリジン。browser.ts がこの宛先へのアクセスをローカルファイルで応答する */
export const ORIGIN = 'http://omni.render';
export const FONT_DIR = path.dirname(createRequire(import.meta.url).resolve('@fontsource-variable/noto-sans-jp/index.css'));

/** アクセント色の上に置く文字色。WCAGの相対輝度でコントラストの高いほうを選ぶ */
export function onAccent(hex: string): string {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  const l = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return 1.05 / (l + 0.05) >= (l + 0.05) / 0.056 ? '#ffffff' : '#0d1015';
}

export function page(body: string, cat: Category, transparent = false): string {
  return `<!doctype html><html lang="ja"><head><meta charset="utf-8"><link rel="stylesheet" href="${ORIGIN}/font/index.css"><style>${CSS}</style></head>
<body class="theme-${cat.theme}"${transparent ? ' data-transparent' : ''} style="--accent:${cat.accent};--on-accent:${onAccent(cat.accent)}">${body}</body></html>`;
}

const svg = (paths: string, cls = '', width = 3) =>
  `<svg class="${cls}" viewBox="0 0 24 24" fill="none" stroke-width="${width}" stroke-linecap="round" stroke-linejoin="round">${paths}</svg>`;
const CHECK = svg('<path d="M4 12.5l5.5 5.5L20 6.5"/>', '', 3.4);
const ARROW = svg('<path d="M3 12h17M13 5l7 7-7 7"/>', '', 2.4);
const BOOKMARK = svg('<path d="M6 3h12v18l-6-4.6L6 21z"/>', 'save', 1.8);

/** ad を省略したら必ずPR表示を付ける。付け忘れより付けすぎのほうが安全なため */
const header = (cat: Category, ad = true) => `<header class="top"><span>${e(cat.label)}</span>${ad ? '<span class="pr">PR</span>' : ''}</header>`;
const footer = (i: number, total: number, brand: string) =>
  `<footer class="foot"><span class="dots">${Array.from({ length: total }, (_, n) => `<i class="${n === i ? 'on' : ''}"></i>`).join('')}</span><span>${e(brand)}</span></footer>`;

function slideBody(s: Visual): string {
  if (s.layout === 'screenshot') {
    return `<h2>${e(s.heading)}</h2><div class="device"><div class="bar"><i></i><i></i><i></i><span>${e(s.host)}</span><b>${e(s.date)}時点</b></div><img src="/asset/capture.jpg" alt=""></div>`;
  }
  if (s.layout === 'hook') return `<h1>${e(s.heading)}</h1>`;
  const head = `<h2>${e(s.heading)}</h2>`;
  switch (s.layout) {
    case 'bullets':
      return `${head}<ul>${(s.items ?? []).map((t) => `<li>${CHECK}<span>${e(t)}</span></li>`).join('')}</ul>`;
    case 'steps':
      return `${head}<ul>${(s.items ?? []).map((t, i) => `<li><b>${i + 1}</b><span>${e(t)}</span></li>`).join('')}</ul>`;
    case 'compare': {
      if (!s.compare) return head;
      const { leftLabel, rightLabel, rows } = s.compare;
      return `${head}<table><colgroup><col class="label"><col><col></colgroup><thead><tr><th></th><th>${e(leftLabel)}</th><th class="win">${e(rightLabel)}</th></tr></thead><tbody>${rows
        .map((r) => `<tr><th>${e(r.label)}</th><td>${e(r.left)}</td><td class="win">${e(r.right)}</td></tr>`)
        .join('')}</tbody></table>`;
    }
    case 'number':
      return s.number
        ? `${head}<div class="figure"><span class="v">${e(s.number.value)}</span><span class="u">${e(s.number.unit)}</span></div><p class="cap">${e(s.number.caption)}</p>`
        : head;
  }
}

const fitClass = (s: Visual) => (s.layout === 'screenshot' ? 'fit with-shot' : 'fit');

export interface CarouselContext {
  cat: Category;
  brand: string;
  profileLinkId: string;
  /** 指定すると、最終枚をコメント誘導にする */
  commentKeyword?: string;
  /** false は広告リンクのないネタだけ。PR表示を外し、最終枚を保存の案内にする */
  ad?: boolean;
}

export function carouselPages(c: { cover: Content['carousel']['cover']; slides: Visual[] }, ctx: CarouselContext): string[] {
  const total = c.slides.length + 2;
  const cover = `<main class="frame feed cover">${header(ctx.cat, ctx.ad)}<section class="fit"><p class="kicker">${e(c.cover.kicker)}</p><h1>${e(c.cover.title)}</h1></section><div class="panel"><p>${e(c.cover.subtitle)}</p>${ARROW}</div></main>`;
  const slides = c.slides.map(
    (s, i) => `<main class="frame feed">${header(ctx.cat, ctx.ad)}<section class="${fitClass(s)}">${slideBody(s)}</section>${footer(i + 1, total, ctx.brand)}</main>`,
  );
  const link = ctx.ad === false
    ? 'フォローすると<wbr>続きのネタも届きます'
    : ctx.commentKeyword
    ? `<mark>${e(ctx.commentKeyword)}</mark>とコメントで<wbr>リンクをDMで送ります`
    : `詳細はプロフィールの<wbr>リンク【${e(ctx.profileLinkId)}】から`;
  const cta = `<main class="frame feed cta">${header(ctx.cat, ctx.ad)}<section class="fit">${BOOKMARK}<h1>保存して<wbr>見返してね</h1><p class="link">${link}</p></section>${footer(total - 1, total, ctx.brand)}</main>`;
  return [cover, ...slides, cta].map((b) => page(b, ctx.cat));
}

/** header: false なら、ズームさせない見出しを後から重ねるための空白だけを残す。opening は冒頭用の大きな文字 */
export const scenePage = (s: Visual, cat: Category, opts: { header?: boolean; opening?: boolean; ad?: boolean } = {}): string =>
  page(
    `<main class="frame short${opts.opening ? ' opening' : ''}">${header(cat, opts.ad).replace('class="top"', opts.header === false ? 'class="top ghost"' : 'class="top"')}<section class="${fitClass(s)}">${slideBody(s)}</section><div class="base"></div></main>`,
    cat,
  );

/** 動画の上部に固定で重ねる、カテゴリ名とPR表示。ズームで見切れないよう背景とは別に描く */
export const headerPage = (cat: Category, ad = true): string => page(`<div class="fit headline">${header(cat, ad)}</div>`, cat, true);

export function telopPage(line: Line, cat: Category, opening = false): string {
  // 強調語をHTML化する。重なりを避けるため、長い語から1回だけ置き換える
  let html = e(line.text);
  for (const w of [...line.emphasis].sort((a, b) => b.length - a.length)) {
    const word = e(w);
    if (word && html.includes(word) && !/<em>/.test(html)) html = html.replace(word, () => `<em>${word}</em>`);
  }
  return page(`<main class="telop fit${opening ? ' big' : ''}"><p>${html.replace(/\n/g, '<br>')}</p></main>`, cat, true);
}
