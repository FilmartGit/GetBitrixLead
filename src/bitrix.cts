import type { CheckedConnection, ReadStatus, WebhookScopes } from './connection.js';
import { webhookRedactor } from './export-secrets.cjs';

export function parseWebhook(value: unknown) {
  if (typeof value !== 'string') return null;

  const url = URL.parse(value.trim());
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    return null;
  }

  const parts = /^(\/rest\/\d+\/[\w-]+)(?:\/[a-z][a-z\d.]*|\/)?$/i.exec(url.pathname);
  return parts ? new URL(parts[1] + '/', url.origin) : null;
}

export async function requestCrm(webhook: URL, method: string, params: object, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const timeout = AbortSignal.timeout(10_000);
  let response: Response;
  try {
    response = await fetch(new URL(method + '.json', webhook), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params),
      redirect: 'error',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
  } catch {
    signal?.throwIfAborted();
    return { status: 'network' } as const;
  }

  const payload: { error?: string; result?: unknown; next?: unknown; total?: unknown } | null =
    await response.json().catch(() => null);
  signal?.throwIfAborted();
  const code = typeof payload?.error === 'string' ? payload.error.toUpperCase() : '';
  const retryAfter = response.headers.get('Retry-After');
  const httpStatus = response.status;

  // Bitrix24 also uses HTTP 401 for insufficient scope, plan restrictions and a manual overload block.
  if (code === 'OVERLOAD_LIMIT') return { status: 'blocked', httpStatus } as const;
  if (httpStatus === 401 && code === 'ACCESS_DENIED') return { status: 'plan', httpStatus } as const;
  if (['ACCESS_DENIED', 'INSUFFICIENT_SCOPE', 'USER_ACCESS_ERROR'].includes(code)) {
    return { status: 'forbidden', httpStatus } as const;
  }
  if (code === 'OPERATION_TIME_LIMIT') {
    return { status: 'service', reason: 'operation-time-limit', retryAfter, httpStatus } as const;
  }
  if (httpStatus === 429 || [
    'QUERY_LIMIT_EXCEEDED',
    'BITRIX_REST_V3_EXCEPTION_RATELIMITEXCEPTION',
    'BITRIX_REST_V3_EXCEPTION_LIMITER_QUERYTIMELIMITEXCEPTION',
  ].includes(code)) {
    return { status: 'service', reason: 'rate-limit', retryAfter, httpStatus } as const;
  }
  if (['INVALID_CREDENTIALS', 'NO_AUTH_FOUND', 'EXPIRED_TOKEN', 'INVALID_TOKEN'].includes(code) ||
      (httpStatus === 401 && !code)) {
    return { status: 'auth', httpStatus } as const;
  }
  if (httpStatus === 403) return { status: 'forbidden', httpStatus } as const;
  if (httpStatus === 408 || httpStatus >= 500 ||
      ['INTERNAL_SERVER_ERROR', 'ERROR_UNEXPECTED_ANSWER'].includes(code)) {
    return { status: 'service', reason: 'server', retryAfter, httpStatus } as const;
  }
  if (timeout.aborted && !payload) return { status: 'network' } as const;
  if (!response.ok || code || payload?.result === undefined) {
    return { status: 'invalid-response', httpStatus } as const;
  }

  return { status: 'ok', payload } as const;
}

async function probeRead(webhook: URL, entityTypeId: number): Promise<ReadStatus> {
  const response = await requestCrm(webhook, 'crm.item.list', { entityTypeId, select: ['id'], start: 0 });
  if (response.status !== 'ok') return response.status;
  const result = response.payload.result as { items?: unknown } | null;
  return Array.isArray(result?.items) ? 'ok' : 'invalid-response';
}

async function readScopes(webhook: URL): Promise<WebhookScopes> {
  // Omit "full": the complete portal catalogue is not the webhook's permissions.
  const response = await requestCrm(webhook, 'scope', {});
  if (response.status !== 'ok') return { status: response.status };
  const { result } = response.payload;
  if (!Array.isArray(result) || result.some((code) => typeof code !== 'string' || !/^[a-z][\w.-]*$/i.test(code))) {
    return { status: 'invalid-response' };
  }
  const redact = webhookRedactor(webhook);
  return { status: 'ok', codes: [...new Set((result as string[]).filter((code) => redact(code) === code))].sort() };
}

export async function checkConnection(webhook: URL): Promise<CheckedConnection> {
  const scopes = await readScopes(webhook);
  // The three probes call the same REST method; don't repeat it during a portal-wide failure.
  const stop = (status: ReadStatus) => ['auth', 'blocked', 'plan', 'network', 'service'].includes(status);
  const { status } = scopes;
  const leads = status === 'auth' || status === 'blocked' || status === 'network' ? status : await probeRead(webhook, 1);
  const deals = stop(leads) ? leads : await probeRead(webhook, 2);
  const contacts = stop(deals) ? deals : await probeRead(webhook, 3);
  return { kind: 'checked', portal: webhookRedactor(webhook)(webhook.host), access: { leads, deals, contacts }, scopes };
}
