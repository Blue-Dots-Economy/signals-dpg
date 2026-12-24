import { createApiClient } from './api-client';
import { readApiError } from './api-error';

const apiClient = createApiClient();

/** What the age step needs from `GET /accounts/{id}`. */
export interface AccountAge {
  /** An age is recorded for the account. */
  ageKnown: boolean;
  /** The recorded age is a minor's. */
  isMinor: boolean;
}

interface AccountBody {
  age_known?: boolean;
  is_minor?: boolean;
}

const accountPath = (accountId: string): string => `/api/v1/accounts/${encodeURIComponent(accountId)}`;

/**
 * The account's age state. A child's own session gets neither field; that
 * reads as known and not a minor, because the guardian's account owns it.
 */
export async function getAccountAge(accountId: string): Promise<AccountAge> {
  const { data: body } = await apiClient.get<AccountBody>(accountPath(accountId));
  return { ageKnown: body.age_known ?? true, isMinor: body.is_minor === true };
}

/**
 * Records the account holder's age (`PATCH /accounts/{id}`). `If-Match: *`:
 * the age is written once, so there is no read to be stale against. The API
 * keeps no minor's age on an account and answers 422
 * `U18_NOT_ALLOWED`: that is the "this person is a minor" answer, not a failure.
 */
export async function setAccountAge(accountId: string, age: number): Promise<{ isMinor: boolean }> {
  try {
    await apiClient.patch(accountPath(accountId), { age }, { headers: { 'If-Match': '*' } });
    return { isMinor: false };
  } catch (err) {
    const info = readApiError(err);
    if (info.status === 422 && info.code === 'U18_NOT_ALLOWED') return { isMinor: true };
    throw err;
  }
}
