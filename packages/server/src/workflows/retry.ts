import { ERROR_CODES, isPlatformError } from '../../../shared/src/index.ts';
import { AccountAnomalyError } from './anomaly.ts';

export class SideEffectGuard {
  private committed = false;

  markCommitted(): void {
    this.committed = true;
  }

  isCommitted(): boolean {
    return this.committed;
  }
}

export interface RetryOptions {
  maxRetries?: number;
  baseDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  guard?: SideEffectGuard;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

export function isRetryableError(err: unknown, guard: SideEffectGuard): boolean {
  // Never retry once an irreversible side-effect (submit/publish) has been initiated!
  if (guard.isCommitted()) {
    return false;
  }

  if (err instanceof AccountAnomalyError) {
    return false;
  }

  if (isPlatformError(err)) {
    return (
      err.code === ERROR_CODES.TIMEOUT ||
      err.code === ERROR_CODES.CDP_ERROR ||
      err.code === ERROR_CODES.ELEMENT_NOT_FOUND
    );
  }

  return false;
}

export async function withRetry<T>(
  fn: (attempt: number, guard: SideEffectGuard) => Promise<T>,
  options: RetryOptions = {},
): Promise<T> {
  const maxRetries = options.maxRetries ?? 2;
  const baseDelayMs = options.baseDelayMs ?? 400;
  const sleep = options.sleep ?? defaultSleep;
  const guard = options.guard ?? new SideEffectGuard();

  let attempt = 0;
  while (true) {
    attempt += 1;
    try {
      return await fn(attempt, guard);
    } catch (err) {
      if (attempt > maxRetries || !isRetryableError(err, guard)) {
        throw err;
      }
      await sleep(baseDelayMs * attempt);
    }
  }
}
