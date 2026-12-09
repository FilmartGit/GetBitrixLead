import { setTimeout } from 'node:timers/promises';
import { requestCrm } from './bitrix.cjs';
import type { ExportConfig } from './export-config.js';

type RestSuccess = Extract<Awaited<ReturnType<typeof requestCrm>>, { status: 'ok' }>;
type RetryReason = 'network' | 'server' | 'rate-limit' | 'operation-time-limit';
type FailureReason = RetryReason | 'auth' | 'forbidden' | 'plan' | 'blocked' | 'invalid-response';

export interface RetryNotice {
  reason: RetryReason;
  retry: number;
  delayMs: number;
}

export interface ExportContext {
  config: ExportConfig;
  signal: AbortSignal;
  request(method: string, params: object, options?: { allowForbidden?: boolean }): Promise<RestSuccess['payload']>;
}

export class ExportRestError extends Error {
  constructor(
    readonly reason: FailureReason,
    readonly attempts: number,
    readonly method: string,
    readonly httpStatus?: number,
  ) {
    super('Не удалось выполнить REST-запрос Bitrix24.');
    this.name = 'ExportRestError';
  }
}

interface QueueClock {
  now(): number;
  sleep(ms: number, signal: AbortSignal): Promise<void>;
}

const systemClock: QueueClock = {
  now: Date.now,
  async sleep(ms, signal) {
    // Node truncates values above the maximum timer duration to 1 ms.
    while (ms > 0) {
      const chunk = Math.min(ms, 2_147_483_647);
      await setTimeout(chunk, undefined, { signal });
      ms -= chunk;
    }
  },
};

function parseRetryAfter(value: string | null, now: number) {
  const header = value?.trim();
  if (!header) return 0;
  if (/^\d+$/.test(header)) return Math.min(Number(header) * 1000, Number.MAX_SAFE_INTEGER);
  const date = Date.parse(header);
  return Number.isFinite(date) ? Math.max(0, date - now) : 0;
}

export class ExportQueue {
  private tail = Promise.resolve();

  constructor(private readonly clock: QueueClock = systemClock) {}

  enqueue<T>(
    webhook: URL,
    config: ExportConfig,
    run: (context: ExportContext) => Promise<T>,
    onRetry?: (notice: RetryNotice) => void,
  ) {
    if (!Number.isSafeInteger(config.intervalMs) || config.intervalMs < 0) {
      throw new RangeError('Интервал запросов должен быть неотрицательным целым числом.');
    }

    const snapshot = structuredClone(config);
    const controller = new AbortController();
    const { signal } = controller;
    const result = this.tail.then(() => {
      signal.throwIfAborted();
      return this.run(webhook, snapshot, signal, run, onRetry);
    });
    this.tail = result.then(() => {}, () => {});
    return { result, cancel: () => controller.abort() };
  }

  private async run<T>(
    webhook: URL,
    config: ExportConfig,
    cancellation: AbortSignal,
    run: (context: ExportContext) => Promise<T>,
    onRetry?: (notice: RetryNotice) => void,
  ): Promise<T> {
    const failure = new AbortController();
    const signal = AbortSignal.any([cancellation, failure.signal]);
    const intervalMs = config.intervalMs;
    let hasRequested = false;
    let closed = false;
    let requests: Promise<unknown> = Promise.resolve();
    const request: ExportContext['request'] = (method, params, options) => {
      if (closed) return Promise.reject(new Error('Выгрузка уже завершена.'));
      const next = requests.then(async () => {
        signal.throwIfAborted();
        if (hasRequested && intervalMs > 0) await this.clock.sleep(intervalMs, signal);
        hasRequested = true;
        return this.call(webhook, method, params, intervalMs, signal, onRetry, options?.allowForbidden);
      });
      // Handle early rejection here; the job must also fail if a request wasn't awaited.
      void next.catch(() => {});
      requests = next;
      return next;
    };

    try {
      const result = await run({ config, signal, request });
      closed = true;
      await requests;
      signal.throwIfAborted();
      return result;
    } catch (error) {
      failure.abort();
      throw error;
    } finally {
      closed = true;
      await requests.catch(() => {});
    }
  }

  private async call(
    webhook: URL,
    method: string,
    params: object,
    intervalMs: number,
    signal: AbortSignal,
    onRetry?: (notice: RetryNotice) => void,
    allowForbidden = false,
  ) {
    for (let attempt = 1; ; attempt++) {
      signal.throwIfAborted();
      const response = await requestCrm(webhook, method, params, signal);
      if (response.status === 'ok') return response.payload;

      const { status } = response;
      if (status === 'forbidden' && allowForbidden) return { result: null };
      if (status !== 'network' && status !== 'service') throw new ExportRestError(status, attempt, method, response.httpStatus);
      const reason = status === 'network' ? 'network' : response.reason;
      if (attempt === 4) {
        throw new ExportRestError(reason, attempt, method, status === 'service' ? response.httpStatus : undefined);
      }

      const delayMs = Math.max(
        intervalMs,
        1000 * 2 ** (attempt - 1),
        status === 'service' ? parseRetryAfter(response.retryAfter, this.clock.now()) : 0,
        reason === 'operation-time-limit' ? 300_000 : 0,
      );
      onRetry?.({ reason, retry: attempt, delayMs });
      await this.clock.sleep(delayMs, signal);
    }
  }
}
