export type ApiErrorKind = 'rate' | 'auth' | 'forbidden' | 'transient' | 'other';

export class ApiError extends Error {
  readonly service: string;
  readonly status: number;
  readonly kind: ApiErrorKind;
  readonly retryAfterSec: number | null;

  constructor(service: string, status: number, kind: ApiErrorKind, message: string, retryAfterSec: number | null = null) {
    super(`[${service}] HTTP ${status} (${kind}): ${message}`);
    this.name = 'ApiError';
    this.service = service;
    this.status = status;
    this.kind = kind;
    this.retryAfterSec = retryAfterSec;
  }

  /** Kill Switch を作動させるべきエラーか */
  get fatal(): boolean {
    return this.kind === 'rate' || this.kind === 'auth' || this.kind === 'forbidden';
  }
}

/** 設定不足など、人間が直すまで再実行しても無駄なエラー */
export class ConfigError extends Error {
  override name = 'ConfigError';
}

/** 品質基準を満たす投稿を作れなかった。投稿しないのが正しい結果 */
export class QualityError extends Error {
  override name = 'QualityError';
}

/** 公開リクエストの応答が途切れ、投稿されたかどうか分からない。自動再送すると二重投稿になり得る */
export class AmbiguousPublishError extends Error {
  override name = 'AmbiguousPublishError';
}

export class KillSwitchActiveError extends Error {
  override name = 'KillSwitchActiveError';
}

export const errorMessage = (e: unknown): string => (e instanceof Error ? e.message : String(e));
