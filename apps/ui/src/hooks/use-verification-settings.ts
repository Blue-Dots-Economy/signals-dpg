import * as React from 'react';
import { useQuery } from '@tanstack/react-query';
import type { EnabledVerificationSettings } from '@dpg/schemas/feature_config';
import { createApiClient } from '@/lib/api-client';
import { queryKeys } from '@/lib/query-keys';

type SchemaEntry = { kind: string; network?: string; schema: unknown };

const isStringArray = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');

/** Reads one domain's enabled verification block out of a `config.json` entry; `null` when off or malformed. */
function readVerification(config: unknown, domain: string): EnabledVerificationSettings | null {
  if (typeof config !== 'object' || config === null || !('domains' in config)) return null;
  const domains = config.domains;
  if (typeof domains !== 'object' || domains === null || !(domain in domains)) return null;
  const entry: unknown = Object.entries(domains).find(([key]) => key === domain)?.[1];
  if (typeof entry !== 'object' || entry === null || !('verification' in entry)) return null;
  const v = entry.verification;
  if (typeof v !== 'object' || v === null || !('enabled' in v) || v.enabled !== true || !('fields' in v)) return null;
  const fields = v.fields;
  if (typeof fields !== 'object' || fields === null || !('required' in fields) || !isStringArray(fields.required)) return null;
  const optional = 'optional' in fields && isStringArray(fields.optional) ? fields.optional : [];
  const confirmation = 'bulk_upload_confirmation' in v && v.bulk_upload_confirmation === 'optional' ? 'optional' : 'mandatory';
  return {
    enabled: true,
    level: 'verification',
    bulk_upload_confirmation: confirmation,
    fields: { required: fields.required, optional },
  };
}

const apiClient = createApiClient();

async function fetchFeatureConfig(networkId: string): Promise<unknown> {
  const response = await apiClient.get<SchemaEntry[]>('/api/v1/network/schemas', {
    params: { network: networkId, include_config: 'true' },
  });
  return response.data.find((e: SchemaEntry) => e.kind === 'config' && e.network === networkId)?.schema ?? null;
}

function useFeatureConfig(networkId: string): unknown {
  const { data } = useQuery({
    queryKey: queryKeys.featureConfig(networkId),
    queryFn: () => fetchFeatureConfig(networkId),
    enabled: Boolean(networkId),
    staleTime: 5 * 60 * 1000,
  });
  return data ?? null;
}

/** A domain's verification settings from `config.json` (API 7), or `null` when verification is off. */
export function useVerificationSettings(networkId: string, domain: string | undefined): EnabledVerificationSettings | null {
  const config = useFeatureConfig(networkId);
  return domain ? readVerification(config, domain) : null;
}

/** Of `domains`, the ones that use verification. */
export function useVerifyingDomains(networkId: string, domains: readonly string[]): string[] {
  const config = useFeatureConfig(networkId);
  return React.useMemo(() => domains.filter((domain) => readVerification(config, domain) !== null), [config, domains]);
}
