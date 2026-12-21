import type { FastifyBaseLogger } from 'fastify';
import { opaConfig } from '@/config';

export type OpaReply = { kind: 'ok'; body: unknown } | { kind: 'unavailable'; reason: string };

export interface OpaRequest {
  method: 'GET' | 'POST';
  /** Path under the OPA address, starting with `/v1/data/`. */
  path: string;
  body?: unknown;
  /** Prefix for log events, e.g. `opa_decision` gives `opa_decision_failed`. */
  logPrefix: string;
  /** Ids only; merged into every log line. */
  logContext?: Record<string, string>;
}

/**
 * One call to the OPA sidecar. Never throws: no address, a network error, a
 * timeout (`OPA_TIMEOUT_MS`, covering the body read), a non-2xx answer, a
 * redirect or a body that is not JSON is `unavailable`.
 */
export async function queryOpa(request: OpaRequest, log: FastifyBaseLogger): Promise<OpaReply> {
  const context = request.logContext ?? {};
  if (!opaConfig.url) {
    log.error(context, `${request.logPrefix}_not_configured`);
    return { kind: 'unavailable', reason: 'not configured' };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opaConfig.timeout_ms);
  try {
    const response = await fetch(`${opaConfig.url}${request.path}`, {
      method: request.method,
      ...(request.body === undefined
        ? {}
        : {
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(request.body),
          }),
      signal: controller.signal,
      // A redirect could point the query at another server; never follow one.
      redirect: 'error',
    });
    if (!response.ok) {
      log.error({ ...context, status: response.status }, `${request.logPrefix}_failed`);
      return { kind: 'unavailable', reason: `status ${response.status}` };
    }
    const text = await response.text();
    try {
      return { kind: 'ok', body: JSON.parse(text) };
    } catch {
      log.error(context, `${request.logPrefix}_malformed`);
      return { kind: 'unavailable', reason: 'invalid json' };
    }
  } catch (err) {
    if (controller.signal.aborted) {
      log.error({ ...context, timeout_ms: opaConfig.timeout_ms }, `${request.logPrefix}_timeout`);
      return { kind: 'unavailable', reason: 'timeout' };
    }
    log.error({ ...context, err }, `${request.logPrefix}_unreachable`);
    return { kind: 'unavailable', reason: 'unreachable' };
  } finally {
    clearTimeout(timer);
  }
}
