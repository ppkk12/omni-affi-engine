import type { Config } from '../config.ts';
import { AmbiguousPublishError, ApiError, type ApiErrorKind } from '../lib/errors.ts';
import { kindFromStatus, requestJson, sleep } from '../lib/http.ts';

/** Graph API は権限切れもレート超過も HTTP 400 で返すことがあるので、本文のコードで判定する */
export function classifyGraph(status: number, body: string): ApiErrorKind {
  let code = 0;
  let subcode = 0;
  let transient = false;
  try {
    const err = (JSON.parse(body) as { error?: { code?: number; error_subcode?: number; is_transient?: boolean } }).error;
    code = err?.code ?? 0;
    subcode = err?.error_subcode ?? 0;
    transient = err?.is_transient ?? false;
  } catch {
    /* 本文がJSONでなければHTTPステータスだけで判定 */
  }
  if (code === 190 || code === 102) return 'auth';
  if ([4, 17, 32, 613].includes(code) || (code >= 80000 && code <= 80014) || subcode === 2207042) return 'rate';
  // 368: 規約違反などによる一時ブロック / 2207051: スパム判定による投稿制限
  if (code === 10 || (code >= 200 && code <= 299) || code === 368 || subcode === 2207051) return 'forbidden';
  if (transient || code === 1 || code === 2) return 'transient';
  return kindFromStatus(status);
}

/**
 * Metaのアプリには2方式あり、トークンの頭で見分けられる。
 * IG… は Instagram ログイン（graph.instagram.com、60日ごとに延長）、
 * それ以外は統合ログイン（graph.facebook.com、期限はMetaの設定で決まり延長APIの対象外）。
 */
export const isInstagramLoginToken = (token: string | undefined): boolean => !!token?.startsWith('IG');
export const graphBase = (cfg: Config): string => cfg.IG_API_BASE ?? (isInstagramLoginToken(cfg.IG_ACCESS_TOKEN) ? 'https://graph.instagram.com' : 'https://graph.facebook.com');

interface Published {
  id: string;
  url: string | undefined;
}

export class Instagram {
  private readonly cfg: Config;
  constructor(cfg: Config) {
    this.cfg = cfg;
  }

  private call<T>(method: 'GET' | 'POST', path: string, params: Record<string, unknown>, retries = 0): Promise<T> {
    const url = new URL(`${graphBase(this.cfg)}/${this.cfg.IG_API_VERSION}/${path}`);
    if (method === 'GET') for (const [k, v] of Object.entries(params)) url.searchParams.set(k, String(v));
    return requestJson<T>(url, {
      service: 'Instagram',
      method,
      retries,
      timeoutMs: 60_000,
      classify: classifyGraph,
      headers: { authorization: `Bearer ${this.cfg.IG_ACCESS_TOKEN}`, 'content-type': 'application/json' },
      ...(method === 'POST' ? { body: JSON.stringify(params) } : {}),
    });
  }

  /** コンテナ作成は公開されないので、一時障害なら再試行してよい */
  private async container(params: Record<string, unknown>): Promise<string> {
    return (await this.call<{ id: string }>('POST', `${this.cfg.IG_USER_ID}/media`, params, 2)).id;
  }

  private async waitReady(id: string, timeoutSec = 600): Promise<void> {
    const deadline = Date.now() + timeoutSec * 1000;
    for (;;) {
      const s = await this.call<{ status_code: string; status?: string }>('GET', id, { fields: 'status_code,status' }, 3);
      if (s.status_code === 'FINISHED') return;
      if (s.status_code === 'ERROR' || s.status_code === 'EXPIRED') {
        throw new ApiError('Instagram', 200, 'other', `メディア処理に失敗: ${s.status ?? s.status_code}`);
      }
      if (Date.now() > deadline) throw new ApiError('Instagram', 200, 'other', `メディア処理が${timeoutSec}秒以内に終わりません`);
      await sleep(this.cfg.POLL_INTERVAL_SEC * 1000);
    }
  }

  private async publish(creationId: string): Promise<Published> {
    // 再試行すると二重投稿になり得るため、公開リクエストは1回だけ
    const { id } = await this.call<{ id: string }>('POST', `${this.cfg.IG_USER_ID}/media_publish`, { creation_id: creationId }).catch((e) => {
      if (e instanceof ApiError && e.kind === 'transient') throw new AmbiguousPublishError(`公開リクエストの応答がありません。Instagramで投稿の有無を確認してください: ${e.message}`);
      throw e;
    });
    const info = await this.call<{ permalink?: string }>('GET', id, { fields: 'permalink' }, 2).catch(() => ({ permalink: undefined }));
    return { id, url: info.permalink };
  }

  async postCarousel(imageUrls: string[], caption: string): Promise<Published> {
    const children: string[] = [];
    for (const image_url of imageUrls) children.push(await this.container({ image_url, is_carousel_item: true }));
    for (const id of children) await this.waitReady(id);
    const parent = await this.container({ media_type: 'CAROUSEL', children: children.join(','), caption });
    await this.waitReady(parent);
    return this.publish(parent);
  }

  async postReel(videoUrl: string, coverUrl: string, caption: string): Promise<Published> {
    const id = await this.container({
      media_type: 'REELS',
      video_url: videoUrl,
      cover_url: coverUrl,
      caption,
      share_to_feed: true,
      ...(this.cfg.IG_AI_LABEL ? { is_ai_generated: true } : {}),
    });
    await this.waitReady(id);
    return this.publish(id);
  }

  async insights(mediaId: string): Promise<Record<string, number>> {
    const res = await this.call<{ data: { name: string; values?: { value: number }[]; total_value?: { value: number } }[] }>(
      'GET', `${mediaId}/insights`, { metric: 'reach,views,saved,shares,likes,comments' }, 2,
    );
    return Object.fromEntries(res.data.map((m) => [m.name, m.total_value?.value ?? m.values?.[0]?.value ?? 0]));
  }

  whoami = (): Promise<{ username?: string }> => this.call('GET', this.cfg.IG_USER_ID!, { fields: 'username' }, 1);

  /** このトークンで投稿できるアカウントの一覧 */
  async accounts(): Promise<{ id: string; username: string }[]> {
    if (isInstagramLoginToken(this.cfg.IG_ACCESS_TOKEN)) {
      const me = await this.call<{ user_id: string; username: string }>('GET', 'me', { fields: 'user_id,username' }, 1);
      return [{ id: String(me.user_id), username: me.username }];
    }
    return (await this.call<{ data: { id: string; username: string }[] }>('GET', 'me/assigned_instagram_accounts', { fields: 'id,username' }, 1)).data;
  }

  /** 60日で失効する長期トークンを延長する（Instagram Login のトークンだけが対象） */
  async refreshToken(): Promise<{ token: string; expiresInDays: number }> {
    const url = new URL(`${graphBase(this.cfg)}/refresh_access_token`);
    url.search = new URLSearchParams({ grant_type: 'ig_refresh_token', access_token: this.cfg.IG_ACCESS_TOKEN! }).toString();
    const r = await requestJson<{ access_token: string; expires_in: number }>(url, { service: 'Instagram', retries: 2, classify: classifyGraph });
    return { token: r.access_token, expiresInDays: Math.floor(r.expires_in / 86_400) };
  }
}
