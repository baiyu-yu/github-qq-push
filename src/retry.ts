/**
 * Bounded retry helper.
 *
 * Every retry in this project is deliberately bounded: a permanently broken
 * bot, group or remote API must never block later pushes or grow a backlog.
 * Retries are in-memory only (no disk queue) and happen right where the
 * operation is performed, so nothing accumulates on the server.
 */

export interface RetryOptions {
  /** Total attempts, including the first one. Defaults to 3. */
  attempts?: number;
  /** Delay before the second attempt. Doubles on each further attempt. */
  baseDelayMs?: number;
  /** Upper bound for a single delay. */
  maxDelayMs?: number;
  /** Short label used in logs and error messages. */
  label?: string;
}

export class RetryExhaustedError extends Error {
  public readonly attempts: number;
  public readonly cause?: unknown;

  constructor(message: string, attempts: number, cause?: unknown) {
    super(message);
    this.name = "RetryExhaustedError";
    this.attempts = attempts;
    this.cause = cause;
  }
}

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Delay before attempt `attempt + 1`, clamped to maxDelayMs. */
export function retryDelay(attempt: number, baseDelayMs: number, maxDelayMs: number): number {
  return Math.min(maxDelayMs, baseDelayMs * Math.pow(2, Math.max(0, attempt - 1)));
}

/**
 * Run `fn`, retrying failures a bounded number of times with exponential
 * backoff. Rejects with a RetryExhaustedError after the last attempt.
 */
export async function withRetry<T>(fn: () => Promise<T>, options: RetryOptions = {}): Promise<T> {
  const attempts = Math.max(1, Math.floor(options.attempts ?? 3));
  const baseDelayMs = Math.max(0, options.baseDelayMs ?? 500);
  const maxDelayMs = Math.max(baseDelayMs, options.maxDelayMs ?? 4000);
  const label = options.label ?? "operation";

  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      if (attempt >= attempts) break;
      const delay = retryDelay(attempt, baseDelayMs, maxDelayMs);
      console.warn(
        `[Retry] ${label} failed (attempt ${attempt}/${attempts}), retrying in ${delay}ms: ${describeError(error)}`
      );
      await sleep(delay);
    }
  }

  throw new RetryExhaustedError(
    `[Retry] ${label} failed after ${attempts} attempt(s): ${describeError(lastError)}`,
    attempts,
    lastError
  );
}
