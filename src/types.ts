import { z } from 'zod';

// ---------- 案件 ----------
const OfferShape = z.object({
  id: z.string().regex(/^[a-z0-9-]+$/),
  /** active だけが本番投稿の対象。sample は --dry / preview 専用 */
  status: z.enum(['active', 'paused', 'sample']),
  name: z.string().min(1),
  category: z.string().min(1),
  payoutYen: z.number().nonnegative().default(0),
  /** 省略すると広告ではない集客用のネタになり、PR表記とリンク誘導が付かない */
  affiliateUrl: z.url().optional(),
  /** reach=集客 / revenue=収益。省略時は affiliateUrl の有無で決まる */
  purpose: z.enum(['reach', 'revenue']).optional(),
  /** 実画面スクショを撮る公式ページ。省略すると撮影しない */
  previewUrl: z.url({ protocol: /^https$/ }).optional(),
  /** リンクまとめページ上の番号。キャプションの「プロフィールのリンク【01】」に使う */
  profileLinkId: z.string().default(''),
  summary: z.string().min(1),
  targetAudience: z.string().min(1),
  /** 数値・仕様はここに書いたものしか台本に出せない */
  facts: z.array(z.string().min(1)).min(1),
  merits: z.array(z.string()).min(1),
  demerits: z.array(z.string()).min(1),
  appealPoints: z.array(z.string()).min(1),
  keywords: z.array(z.string()).min(1),
  /** Instagramで「このキーワードをコメントするとDMでリンクを送る」誘導を使う */
  commentDm: z.object({ keyword: z.string().regex(/^[\p{L}\p{N}ー]{2,12}$/u, '2〜12字。空白と記号は使えません') }).optional(),
  /** 運営者本人の使用メモ。空なら一人称の体験談は禁止される */
  experienceNotes: z.array(z.string()).default([]),
  /** 広告主が禁止している訴求 */
  prohibitedClaims: z.array(z.string()).default([]),
  factsCheckedAt: z.iso.date(),
});
export const OfferSchema = OfferShape.superRefine((o, ctx) => {
  const need = (path: string, message: string) => ctx.addIssue({ code: 'custom', path: [path], message });
  if (o.affiliateUrl && !o.profileLinkId) need('profileLinkId', 'affiliateUrl がある案件では必須です');
  if (!o.affiliateUrl && o.commentDm) need('commentDm', '送るリンク（affiliateUrl）がありません');
  if (!o.affiliateUrl && o.purpose === 'revenue') need('affiliateUrl', 'purpose が revenue の案件では必須です');
});
export type Offer = z.infer<typeof OfferSchema>;

/** 集客用（保存・拡散ねらい）か、収益用（案件の深掘り）か */
export type Purpose = 'reach' | 'revenue';
export const purposeOf = (o: Offer): Purpose => o.purpose ?? (o.affiliateUrl ? 'revenue' : 'reach');

export const CategorySchema = z.object({
  label: z.string(),
  theme: z.enum(['dark', 'light']),
  accent: z.string().regex(/^#[0-9a-fA-F]{6}$/),
  voice: z.string(),
  youtubeCategoryId: z.string().default('26'),
  /** 薬機法の厳しい語彙チェックを有効にする */
  pharmaRules: z.boolean().default(false),
});
export type Category = z.infer<typeof CategorySchema>;

export const OfferFileSchema = z.object({
  categories: z.record(z.string(), CategorySchema),
  offers: z.array(OfferSchema),
});

// ---------- トレンド ----------
export interface Trend {
  id: string;
  kind: 'news' | 'sale';
  source: string;
  title: string;
  summary: string;
  url: string;
  publishedAt: string | null;
}

export const SourcesSchema = z.object({
  rss: z.array(z.object({ name: z.string(), url: z.url(), categories: z.array(z.string()).default([]) })),
  rakuten: z.array(z.object({ keyword: z.string(), category: z.string() })).default([]),
});

// ---------- 企画・台本 ----------
export const HOOK_TYPES = ['loss', 'contrarian', 'number', 'experience', 'breaking'] as const;
export type HookType = (typeof HOOK_TYPES)[number];

export const AngleSchema = z.object({
  candidates: z
    .array(
      z.object({
        offerId: z.string(),
        trendId: z.string().describe('使ったトレンドのid。使わないなら空文字'),
        angle: z.string().describe('切り口を40字以内で'),
        pain: z.string().describe('視聴者の具体的な困りごと'),
      }),
    )
    .min(3)
    .max(5),
});

export const HooksSchema = z.object({
  hooks: z
    .array(
      z.object({
        type: z.enum(HOOK_TYPES),
        text: z.string().describe('12〜28字のフック'),
        stopPower: z.number().min(1).max(10),
        specificity: z.number().min(1).max(10),
      }),
    )
    .length(5),
});
export type Hook = z.infer<typeof HooksSchema>['hooks'][number];

export const SlideSchema = z.object({
  layout: z.enum(['hook', 'bullets', 'steps', 'compare', 'number']),
  heading: z.string(),
  items: z.array(z.string()).max(4).optional().describe('layout が bullets / steps のときだけ'),
  compare: z
    .object({
      leftLabel: z.string(),
      rightLabel: z.string(),
      rows: z.array(z.object({ label: z.string(), left: z.string(), right: z.string() })).min(2).max(4),
    })
    .optional()
    .describe('layout が compare のときだけ。right が紹介する商品側'),
  number: z
    .object({ value: z.string(), unit: z.string(), caption: z.string() })
    .optional()
    .describe('layout が number のときだけ'),
});
export type Slide = z.infer<typeof SlideSchema>;

/** コードだけが差し込む画面。LLMのスキーマには含めない */
export interface ScreenshotVisual {
  layout: 'screenshot';
  heading: string;
  host: string;
  date: string;
}
export type Visual = Slide | ScreenshotVisual;

export const LineSchema = z.object({
  text: z.string().describe('1文15〜25字。テロップの改行位置に \\n を1つ入れる'),
  emphasis: z.array(z.string()).max(2).describe('text 内にそのまま出てくる強調語'),
});
export type Line = z.infer<typeof LineSchema>;

export const ContentSchema = z.object({
  carousel: z.object({
    cover: z.object({ kicker: z.string(), title: z.string(), subtitle: z.string() }),
    slides: z.array(SlideSchema).min(3).max(5),
  }),
  video: z.object({
    title: z.string().describe('YouTube のタイトル。40字以内。#Shorts は書かない'),
    scenes: z.array(z.object({ visual: SlideSchema, lines: z.array(LineSchema).min(1).max(4) })).min(4).max(14),
  }),
  caption: z.string().describe('自然な口語。URL・ハッシュタグ・PR表記は書かない'),
  hashtags: z.array(z.string()).min(5).max(8),
});
export type Content = z.infer<typeof ContentSchema>;

export const CRITIC_CATEGORIES = [
  'ai_cliche',
  'too_long',
  'abstract',
  'unnatural',
  'exaggeration',
  'pharma_law',
  'unsupported_claim',
  'fake_experience',
  'salesy',
  'weak_demerit',
] as const;

export const CritiqueSchema = z.object({
  issues: z.array(
    z.object({
      category: z.enum(CRITIC_CATEGORIES),
      quote: z.string().describe('問題の箇所を本文からそのまま抜き出す'),
      points: z.number().min(2).max(20).describe('減点'),
      fix: z.string().describe('具体的な直し方'),
    }),
  ),
});

export interface Issue {
  code: string;
  where: string;
  message: string;
  points: number;
  /** true なら点数に関係なく不合格 */
  block: boolean;
}

// ---------- 状態 ----------
export const CHANNELS = ['instagram_carousel', 'instagram_reel', 'youtube_short', 'tiktok_notice'] as const;
export type Channel = (typeof CHANNELS)[number];

/** 1日2回の投稿枠。時刻は日本時間 */
export const SLOTS = {
  morning: { label: '朝 7:30', hour: 7, minute: 30, channels: ['instagram_carousel'] },
  evening: { label: '夜 19:30', hour: 19, minute: 30, channels: ['instagram_reel', 'youtube_short'] },
} as const satisfies Record<string, { label: string; hour: number; minute: number; channels: readonly Channel[] }>;
export type Slot = keyof typeof SLOTS;

export interface ChannelResult {
  /** sending のまま残っていたら「投稿されたか不明」。二重投稿を避けるため自動再送しない */
  status: 'sending' | 'done' | 'failed';
  at: string;
  remoteId?: string;
  url?: string;
  error?: string;
  /** 投稿されたか不明。人間が確認するまで再送しない */
  ambiguous?: boolean;
}

export type DraftStatus = 'pending' | 'publishing' | 'published' | 'partial' | 'rejected' | 'expired';

export interface HistoryEntry {
  id: string;
  createdAt: string;
  offerId: string;
  category: string;
  angle: string;
  hook: string;
  hookType: HookType;
  trendTitle: string | null;
  trendUrl: string | null;
  score: number;
  status: DraftStatus;
  channels: Partial<Record<Channel, ChannelResult>>;
  /** 勝ちパターン学習用の骨組み */
  structure?: PostStructure;
  /** 続編なら、元になった勝ちネタのID */
  sequelOf?: string;
  purpose?: Purpose;
  /** この下書きを送る投稿先。朝は画像、夜は動画のように枠ごとに変わる */
  targets?: Channel[];
  slot?: Slot;
}

export interface PostStructure {
  cover: string;
  slides: string[];
  scenes: string[];
}

/** 勝ちネタから派生した、優先して作る続編 */
export interface Sequel {
  id: string;
  sourceId: string;
  offerId: string;
  angle: string;
  hook: string;
  variant: 'comparison' | 'drawback' | 'mistakes';
  queuedAt: string;
  status: 'queued' | 'used' | 'dropped';
}

export interface MediaManifest {
  baseUrl: string;
  carousel: string[];
  video: string;
  videoInstagram?: string;
  cover: string;
  durationSec: number;
  credit?: string;
}

export interface Draft {
  id: string;
  createdAt: string;
  offerId: string;
  content: Content;
  media: MediaManifest;
}

export interface PostMetrics {
  offerId: string;
  hookType: HookType;
  category: string;
  updatedAt: string;
  channels: Partial<Record<Channel, Record<string, number>>>;
  /** 自分の平均を100とした相対スコア。測れる数値がなければ null */
  score?: number | null;
  /** 保存数 ÷ リーチ */
  saveRate?: number | null;
  winner?: boolean;
}
export interface MetricsFile {
  posts: Record<string, PostMetrics>;
}
