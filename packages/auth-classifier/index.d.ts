export type AuthErrorKind =
  | 'invalid_session'
  | 'forbidden'
  | 'refresh_and_retry'
  | 'reload_storage'
  | 'transient';
export type OtpSendKind = 'connection_error' | 'rate_limited_or_server' | 'ok_or_masked';
export type AlreadyUsedOutcome = 'recovered' | 'keep' | 'revoked';

export interface ReloadedSession {
  refreshToken: string | null;
  expiresAt: number | null | undefined;
}

export type StoredSessionState =
  | { kind: 'no_session' }
  | { kind: 'valid'; userId: string }
  | { kind: 'refresh_failed_transient'; userId: string; reason: string }
  | { kind: 'revoked'; reason: string };

export function classifyAuthError(err: unknown): AuthErrorKind;
export function classifyOtpSendError(err: unknown): OtpSendKind;
export function decideAlreadyUsedOutcome(
  prevRefreshToken: string | null,
  reloaded: ReloadedSession | null,
  nowMs?: number,
): AlreadyUsedOutcome;
export function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
): Promise<{ timedOut: true } | { timedOut: false; value: T } | { timedOut: false; error: unknown }>;
