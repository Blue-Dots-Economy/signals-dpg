/**
 * Brand / URL resolution for notification events. Pure helpers — the senders
 * supply the values from network config + env. Colours, shells and copy are
 * notification-service template content.
 */

/** The UI login route under `baseUrl`. */
export function buildCtaUrl(baseUrl: string): string {
  // A loop, not /\/+$/, which backtracks quadratically on long slash runs.
  let base = baseUrl;
  while (base.endsWith('/')) base = base.slice(0, -1);
  return `${base}/auth/login`;
}

/** Sign-off brand name: the network display name when set, else the instance name. */
export function resolveBrandName(opts: {
  networkDisplayName?: string;
  instanceName: string;
}): string {
  const display = opts.networkDisplayName?.trim();
  return display ? display : opts.instanceName;
}

/**
 * Builds the per-recipient CTA resolver.
 *
 * A domain missing from `byDomain` falls back to `FRONTEND_BASE_URL`, which on
 * a split deployment is a blocked host; that is preferred over sending no
 * email. The boot-time unknown-domain warning flags the missing mapping.
 */
export function createCtaUrlResolver(opts: {
  byDomain: Record<string, string>;
  fallbackBaseUrl?: string;
}): (domain: string) => string | undefined {
  const { byDomain, fallbackBaseUrl } = opts;
  return (domain: string) => {
    const origin = byDomain[domain] ?? fallbackBaseUrl;
    return origin ? buildCtaUrl(origin) : undefined;
  };
}
