import { charCount, normalize } from '../lib/text.ts';
import type { Content, Issue, Offer, Slide, Trend } from '../types.ts';

export const SLIDE_MAX_CHARS = 40;
export const LINE_MIN = 15;
export const LINE_MAX = 25;
/**
 * 台本の合計文字数。edge-tts を +18% で実測すると 7.2〜7.8 字/秒。
 * 末尾に足す固定CTA(22字)と文間の間を含めて 30〜45 秒に収まる範囲。
 */
export const SCRIPT_MIN = 205;
export const SCRIPT_MAX = 270;

interface Pattern {
  re: RegExp;
  why: string;
  points: number;
}

/** AI特有の定型文 */
const CLICHES: Pattern[] = [
  { re: /いかがでした(でしょう)?か/, why: 'AI定型文', points: 20 },
  { re: /(が|も|のが)(最大の)?魅力(です|的です)/, why: 'AI定型文', points: 20 },
  { re: /ぜひ[^。\n]{0,10}(チェック|試し|活用|ご覧)/, why: 'AI定型文', points: 20 },
  { re: /革新的|画期的|革命的/, why: 'AI定型文', points: 20 },
  { re: /(してみ|始めてみ|試してみ)てはいかが/, why: 'AI定型文', points: 16 },
  { re: /と言えるでしょう|ではないでしょうか|と言っても過言/, why: 'AI定型文', points: 16 },
  { re: /注目(を集め|され)て|話題沸騰|今話題の|必見/, why: '中身のない煽り', points: 10 },
  { re: /シームレス|ソリューション|可能性を(広げ|秘め)|新時代|次世代の|一歩先/, why: '抽象的な宣伝語', points: 10 },
  { re: /(生活|暮らし|日常|毎日|人生)[をが][^。\n]{0,8}(豊か|変え|彩)/, why: '抽象的な宣伝語', points: 10 },
  { re: /(を|について)(ご紹介|解説)(します|しました|していきます)/, why: 'AI定型文', points: 12 },
  { re: /^(今回|本日|この記事)は/m, why: 'AI定型文', points: 10 },
  { re: /圧倒的|驚きの|驚くほど|神(アプリ|ツール|機能)|最強/, why: '広告くさい誇張', points: 10 },
  { re: /(登録|申し込み|購入)(は|を)?(今すぐ|お早めに|こちら)/, why: '広告くさい誘導', points: 12 },
  { re: /様々な|さまざまな|幅広い|多彩な/, why: '具体性のない語', points: 5 },
];

/** 景品表示法: 根拠資料なしでは使えない断定・最上級 */
const EXAGGERATION: RegExp[] = [
  /絶対(に|、|儲|稼|お得|損)/,
  /必ず[^。\n]{0,8}(でき|なれ|稼|儲|痩|成功|効|得)/,
  /100[%％]|百パーセント/,
  /確実に/,
  /(日本|世界|業界|国内|地域)(一|初|最)/,
  /no\.?\s?1|ナンバーワン|第[一1]位/i,
  /最(安|強|高峰)(値)?/,
  /誰でも[^。\n]{0,8}(稼|儲|できる|簡単)/,
  /永久(に|的)/,
  /(今だけ|本日限り|残りわずか|先着)/,
  /(稼げる|儲かる|元が取れる)/,
];

/** 薬機法: 化粧品・健康系で標榜できない効能 */
const PHARMA: RegExp[] = [
  /治(る|す|り|療|癒)|完治|根治/,
  /(シミ|しみ|シワ|しわ|ニキビ|にきび|クマ|毛穴|たるみ)[^。\n]{0,10}(消|なくな|無くな|減|改善|治|防|予防|効|薄く|撃退)/,
  /(肌|髪|毛)(質)?[^。\n]{0,6}(改善|再生|生まれ変わ|若返|蘇|生え)/,
  /若返|アンチエイジング|老化(を)?(防|予防|止)/,
  /(効果|効能|効き目)(が|を|は|も|あり|抜群|的|絶大)/,
  /副作用(が|は|も)?(な|ゼロ|一切)/,
  /(医師|皮膚科医?|専門家|薬剤師)[^。\n]{0,6}(推奨|推薦|監修|おすすめ|も認め)/,
  /痩せ|脂肪(が|を)?(燃|減|落)|デトックス|永久脱毛/,
  /(肌|角質層?)の(奥|深部)/,
];

const FIRST_PERSON =
  /(私|僕|俺|わたし|ぼく|おれ|自分)(は|が|も|の|、)|使ってみ(た|て|まし)|試してみ(た|まし)|愛用(して|中)|買ってよかった|買って正解|実際に使(った|って)|使い続けて/;

const FW = /[０-９％．，]/g;
const half = (s: string) => s.replace(FW, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0)).replace(/(\d),(?=\d{3})/g, '$1');

const NUMBER_RE =
  /(\d+(?:\.\d+)?)\s*(万円|億円|円|万人|万|億|%|パーセント|割|倍|時間|分|秒|日|週間|週|[ヶか月カケ]月|月|年|歳|代|GB|TB|MB|mAh|W|mm|cm|kg|g|インチ|人|社|[ヶかカ]国|台|プッシュ|ポート|口|回)/gi;

/** "1,480 円" と "1480円"、"ヶ月" と "か月" を同じ形にそろえる */
export function numberClaims(text: string): string[] {
  return [...half(text).matchAll(NUMBER_RE)].map(
    (m) => `${Number(m[1])}${m[2]!.toLowerCase().replace(/パーセント/, '%').replace(/^[ヶカケ](?=月|国)/, 'か')}`,
  );
}

export function slideText(s: Slide): string {
  return [
    s.heading,
    ...(s.items ?? []),
    ...(s.compare?.rows.flatMap((r) => [r.label, r.left, r.right]) ?? []),
    ...(s.number ? [s.number.value, s.number.unit, s.number.caption] : []),
  ].join('\n');
}

/** 検査対象になる全テキストを、場所の名前つきで列挙する */
export function textFields(c: Content): { where: string; text: string }[] {
  return [
    { where: '表紙', text: [c.carousel.cover.kicker, c.carousel.cover.title, c.carousel.cover.subtitle].join('\n') },
    ...c.carousel.slides.map((s, i) => ({
      where: `カルーセル${i + 1}枚目`,
      text: [slideText(s), s.compare?.leftLabel ?? '', s.compare?.rightLabel ?? ''].join('\n'),
    })),
    { where: '動画タイトル', text: c.video.title },
    ...c.video.scenes.flatMap((s, i) => [
      { where: `動画${i + 1}の画面`, text: [slideText(s.visual), s.visual.compare?.leftLabel ?? '', s.visual.compare?.rightLabel ?? ''].join('\n') },
      ...s.lines.map((l, j) => ({ where: `動画${i + 1}の${j + 1}文目`, text: l.text.replace(/\n/g, '') })),
    ]),
    { where: 'キャプション', text: c.caption },
    { where: 'ハッシュタグ', text: c.hashtags.join(' ') },
  ];
}

export function factCorpus(offer: Offer, trend: Trend | null): string {
  return [offer.name, offer.summary, offer.targetAudience, ...offer.facts, ...offer.merits, ...offer.demerits, ...offer.experienceNotes, trend?.title ?? '', trend?.summary ?? ''].join('\n');
}

const bigrams = (s: string): string[] => {
  const t = normalize(s).replace(/[^\p{L}\p{N}]/gu, '');
  return Array.from({ length: Math.max(0, t.length - 1) }, (_, i) => t.slice(i, i + 2));
};

/** 登録済みのデメリットのどれかが、言い換えを含めて書かれているか */
export function mentionsDemerit(chunks: string[], offer: Offer): boolean {
  return chunks.some((c) => {
    const have = new Set(bigrams(c));
    return offer.demerits.some((d) => {
      const want = bigrams(d);
      return want.filter((g) => have.has(g)).length >= Math.max(3, want.length * 0.3);
    });
  });
}

/** フック単体にも台本全体にも使う、法務・事実・定型文の検査 */
export function lintText(where: string, text: string, offer: Offer, trend: Trend | null, pharma: boolean): Issue[] {
  const issues: Issue[] = [];
  const add = (code: string, message: string, points: number, block: boolean) => issues.push({ code, where, message, points, block });

  for (const p of CLICHES) {
    const m = p.re.exec(text);
    if (m) add('ai_cliche', `「${m[0]}」は${p.why}。具体的な事実か場面に言い換える`, p.points, false);
  }
  for (const re of EXAGGERATION) {
    const m = re.exec(text);
    // 案件の facts に同じ表現がそのままある場合だけ、確認済みとみなす
    if (m && !offer.facts.some((f) => f.includes(m[0]))) add('exaggeration', `「${m[0]}」は景表法上の根拠がない断定・最上級表現。削除する`, 20, true);
  }
  if (pharma) {
    for (const re of PHARMA) {
      const m = re.exec(text);
      if (m) add('pharma_law', `「${m[0]}」は薬機法で標榜できない表現。使用感や手順の話に変える`, 25, true);
    }
  }
  if (offer.experienceNotes.length === 0) {
    const m = FIRST_PERSON.exec(text);
    if (m) add('fake_experience', `「${m[0]}」は実体験の裏付けがない一人称表現。「〜な人は」のような第三者視点にする`, 25, true);
  }
  const known = new Set(numberClaims(factCorpus(offer, trend)));
  const year = `${new Date().getFullYear()}年`;
  for (const n of new Set(numberClaims(text))) {
    if (!known.has(n) && n !== year) add('unsupported_claim', `数値「${n}」が案件の facts にない。facts の数値だけを使うか、数値を消す`, 20, true);
  }
  if (/https?:\/\/|www\.|[@＠][a-z0-9_.]{3,}/i.test(text)) add('link', 'URLや@メンションを本文に書かない', 10, true);
  return issues;
}

export function lintContent(c: Content, offer: Offer, trend: Trend | null, pharma: boolean, maxSlides = 5): Issue[] {
  const issues = textFields(c).flatMap((f) => lintText(f.where, f.text, offer, trend, pharma));
  const add = (code: string, where: string, message: string, points: number, block: boolean) =>
    issues.push({ code, where, message, points, block });

  if (c.carousel.slides.length > maxSlides) add('structure', 'カルーセル', `本編が${c.carousel.slides.length}枚。${maxSlides}枚以内にする`, 10, true);
  const demerits = offer.demerits.join(' / ');
  if (!mentionsDemerit(c.carousel.slides.map(slideText), offer)) add('no_demerit', 'カルーセル', `具体的なデメリットか注意点がない。次のどれかを1枚使って書く: ${demerits}`, 12, true);
  // 1文だけでは短く、画面とセリフに分けて書かれることもあるので、前後の場面とつなげて見る
  const scenes = c.video.scenes.map((s) => [slideText(s.visual), ...s.lines.map((l) => l.text.replace(/\n/g, ''))].join('\n'));
  if (!mentionsDemerit(scenes.map((s, i) => `${s}\n${scenes[i + 1] ?? ''}`), offer)) add('no_demerit', '動画', `具体的なデメリットか注意点がない。次のどれかを1文で入れる: ${demerits}`, 12, true);
  const title = charCount(c.carousel.cover.title);
  if (title > 28) add('too_long', '表紙', `タイトルが${title}字。28字以内にする`, 8, true);
  const sub = charCount(c.carousel.cover.kicker) + charCount(c.carousel.cover.subtitle);
  if (sub > 40) add('too_long', '表紙', `kicker と subtitle が合計${sub}字。40字以内にする`, 6, true);

  const slides = [
    ...c.carousel.slides.map((s, i) => ({ s, where: `カルーセル${i + 1}枚目` })),
    ...c.video.scenes.map((s, i) => ({ s: s.visual, where: `動画${i + 1}の画面` })),
  ];
  for (const { s, where } of slides) {
    const n = charCount(slideText(s));
    if (n > SLIDE_MAX_CHARS) add('too_long', where, `画面の文字が合計${n}字。${SLIDE_MAX_CHARS}字以内に削る`, 8, true);
    const missing =
      ((s.layout === 'bullets' || s.layout === 'steps') && !(s.items && s.items.length >= 2)) ||
      (s.layout === 'compare' && !s.compare) ||
      (s.layout === 'number' && !s.number);
    if (missing) add('structure', where, `layout が ${s.layout} なのに対応するデータがない（bullets/steps は items を2つ以上）`, 15, true);
  }

  let total = 0;
  c.video.scenes.forEach((s, i) => {
    if (s.lines.length > 1) add('cut', `動画${i + 1}`, '1シーンに複数の文がある。1文ごとにシーンと画面を分け、2〜3秒で切り替える', 3, false);
    s.lines.forEach((l, j) => {
      const where = `動画${i + 1}の${j + 1}文目`;
      const n = charCount(l.text);
      total += n;
      if (n > LINE_MAX || n < LINE_MIN) {
        add('line_length', where, `${n}字。${LINE_MIN}〜${LINE_MAX}字にする`, 4, n > LINE_MAX + 4 || n < LINE_MIN - 5);
      }
      if (l.text.split('\n').some((row) => charCount(row) > 14)) add('line_break', where, '1行が14字を超える。意味の切れ目に \\n を入れる', 2, false);
    });
  });
  if (total < SCRIPT_MIN || total > SCRIPT_MAX) {
    add('duration', '動画全体', `台本が合計${total}字。30〜45秒に収めるため ${SCRIPT_MIN}〜${SCRIPT_MAX}字にする`, 10, true);
  }
  if (charCount(c.video.title) > 60) add('too_long', '動画タイトル', '60字以内にする', 5, true);

  const cap = charCount(c.caption);
  if (cap < 60 || cap > 600) add('caption_length', 'キャプション', `${cap}字。60〜600字にする`, 6, true);
  if (/[#＃]/.test(c.caption)) add('caption_tag', 'キャプション', 'ハッシュタグは hashtags に分ける', 4, true);
  return issues;
}

export const scoreOf = (issues: Issue[]): number => Math.max(0, 100 - issues.reduce((s, i) => s + i.points, 0));
