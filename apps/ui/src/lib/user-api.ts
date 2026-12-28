import { createApiClient } from './api-client';

const apiClient = createApiClient();

const userPath = (accountId: string): string => `/api/v1/users/${encodeURIComponent(accountId)}`;

/** Domain roles the user may create profiles in (persisted at signup). */
export async function getUserDomains(accountId: string): Promise<string[]> {
  const response = await apiClient.get<{ domains?: string[] }>(userPath(accountId));
  return response.data.domains ?? [];
}

/**
 * Declares a domain for the account (`PATCH /users/{id}`). A declared domain is
 * only ever added, so `If-Match: *`: there is no read to be stale against.
 */
export async function setUserDomains(accountId: string, domains: string[]): Promise<void> {
  await apiClient.patch(userPath(accountId), { domains }, { headers: { 'If-Match': '*' } });
}
