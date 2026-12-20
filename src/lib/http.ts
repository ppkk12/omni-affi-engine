import { ApiError, errorMessage, type ApiErrorKind } from './errors.ts';

export function kindFromStatus(status: number): ApiErrorKind {
  if (status === 429) return 'rate';
  if (status === 401) return 'auth';
  if (status === 403) return 'forbidden';
  if (status === 408 || status >= 500 || status === 0) return 'transient';
  return 'other';
}

export interface RequestOptions extends RequestInit {
  service: string;
  timeoutMs?: number;
  /** 一時的な障害(5xx・通信断)での再試行回数。副作用のあるリクエストでは 0 のままにする */
  retries?: number;
  classify?: (status: number, body: string) => ApiErrorKind;
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export async function request(url: string | URL, opts: RequestOptions): Promise<Response> {
  const { service, timeoutMs = 30_000, retries = 0, classify, ...init } = opts;
  for (let attempt = 0; ; attempt++) {
    let failure: ApiError;
    try {
      const res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
      if (res.ok) return res;
      const body = await res.text().catch(() => '');
      const kind = classify?.(res.status, body) ?? kindFromStatus(res.status);
      const header = Number(res.headers.get('retry-after'));
      failure = new ApiError(service, res.status, kind, body.slice(0, 600), header > 0 ? header : null);
    } catch (e) {
      const cause = e instanceof Error && e.cause ? ` (${errorMessage(e.cause)})` : '';
      failure = new ApiError(service, 0, 'transient', errorMessage(e) + cause);
    }
    if (failure.kind !== 'transient' || attempt >= retries) throw failure;
    await sleep(1000 * 2 ** attempt);
  }
}

export async function requestJson<T>(url: string | URL, opts: RequestOptions): Promise<T> {
  const res = await request(url, opts);
  return (await res.json()) as T;
}
