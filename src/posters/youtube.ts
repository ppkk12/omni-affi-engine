import type { Config } from '../config.ts';
import { ApiError, type ApiErrorKind } from '../lib/errors.ts';
import { kindFromStatus, request, requestJson, sleep } from '../lib/http.ts';

export function classifyYouTube(status: number, body: string): ApiErrorKind {
  if (/invalid_grant|invalid_client|unauthorized_client/.test(body)) return 'auth';
  if (/quotaExceeded|rateLimitExceeded|uploadLimitExceeded|RESOURCE_EXHAUSTED/i.test(body)) return 'rate';
  return kindFromStatus(status);
}

export interface UploadInput {
  video: Uint8Array<ArrayBuffer>;
  title: string;
  description: string;
  tags: string[];
  categoryId: string;
  /** 広告を含むか。省略時は安全側に倒して「含む」と申告する */
  paid?: boolean;
}

export class YouTube {
  private readonly cfg: Config;
  private token: string | null = null;
  constructor(cfg: Config) {
    this.cfg = cfg;
  }

  private async accessToken(): Promise<string> {
    if (this.token) return this.token;
    const r = await requestJson<{ access_token: string }>(`${this.cfg.YT_OAUTH_BASE}/token`, {
      service: 'YouTube',
      method: 'POST',
      retries: 2,
      classify: classifyYouTube,
      body: new URLSearchParams({
        client_id: this.cfg.YT_CLIENT_ID!,
        client_secret: this.cfg.YT_CLIENT_SECRET!,
        refresh_token: this.cfg.YT_REFRESH_TOKEN!,
        grant_type: 'refresh_token',
      }),
    });
    return (this.token = r.access_token);
  }

  async upload(input: UploadInput): Promise<{ id: string; url: string }> {
    const auth = { authorization: `Bearer ${await this.accessToken()}` };
    const size = input.video.byteLength;
    // 再開可能アップロード: ここではセッションを作るだけで、動画はまだ作られない
    const session = await request(
      `${this.cfg.YT_API_BASE}/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status,paidProductPlacementDetails`,
      {
        service: 'YouTube',
        method: 'POST',
        retries: 2,
        classify: classifyYouTube,
        headers: { ...auth, 'content-type': 'application/json; charset=utf-8', 'x-upload-content-type': 'video/mp4', 'x-upload-content-length': String(size) },
        body: JSON.stringify({
          snippet: { title: input.title, description: input.description, tags: input.tags, categoryId: input.categoryId, defaultLanguage: 'ja', defaultAudioLanguage: 'ja' },
          status: { privacyStatus: this.cfg.YT_PRIVACY, selfDeclaredMadeForKids: false },
          paidProductPlacementDetails: { hasPaidProductPlacement: input.paid ?? true },
        }),
      },
    );
    const location = session.headers.get('location');
    if (!location) throw new ApiError('YouTube', session.status, 'other', 'アップロード先URLが返されませんでした');

    // 途中で切れたら、受信済みの位置を問い合わせて続きから送る。同じセッションなので二重投稿にはならない
    let offset = 0;
    for (let attempt = 0; ; attempt++) {
      const res = await this.put(location, auth, input.video, offset, size);
      if (res?.ok) return this.toResult(await res.json());
      if (res && res.status < 500) {
        const body = await res.text();
        throw new ApiError('YouTube', res.status, classifyYouTube(res.status, body), body.slice(0, 600));
      }
      if (attempt >= 4) throw new ApiError('YouTube', res?.status ?? 0, 'transient', 'アップロードが完了しませんでした');
      await sleep(1000 * 2 ** attempt);
      const status = await fetch(location, { method: 'PUT', headers: { ...auth, 'content-range': `bytes */${size}` } }).catch(() => null);
      if (status?.ok) return this.toResult(await status.json());
      const range = /bytes=0-(\d+)/.exec(status?.headers.get('range') ?? '');
      offset = range ? Number(range[1]) + 1 : 0;
    }
  }

  private put(location: string, auth: Record<string, string>, video: Uint8Array<ArrayBuffer>, offset: number, size: number): Promise<Response | null> {
    return fetch(location, {
      method: 'PUT',
      headers: { ...auth, 'content-type': 'video/mp4', 'content-range': `bytes ${offset}-${size - 1}/${size}` },
      body: video.subarray(offset),
      signal: AbortSignal.timeout(300_000),
    }).catch(() => null);
  }

  private toResult(body: unknown): { id: string; url: string } {
    const { id } = body as { id: string };
    return { id, url: `https://www.youtube.com/shorts/${id}` };
  }

  async statistics(ids: string[]): Promise<Map<string, Record<string, number>>> {
    const url = new URL(`${this.cfg.YT_API_BASE}/youtube/v3/videos`);
    url.search = new URLSearchParams({ part: 'statistics', id: ids.join(',') }).toString();
    const r = await requestJson<{ items: { id: string; statistics: Record<string, string> }[] }>(url, {
      service: 'YouTube', retries: 2, classify: classifyYouTube, headers: { authorization: `Bearer ${await this.accessToken()}` },
    });
    return new Map(r.items.map((i) => [i.id, { views: Number(i.statistics.viewCount ?? 0), likes: Number(i.statistics.likeCount ?? 0), comments: Number(i.statistics.commentCount ?? 0) }]));
  }

  verify = async (): Promise<void> => void (await this.accessToken());
}
