import type { RJSFSchema } from '@rjsf/utils';
import type { DotNetworkDomain } from '@/engine/types';
import type { User } from '@/lib/auth-api';

/**
 * The account's name, phone and email under the profile fields that hold the
 * profile's own contact: the domain's first `named_contacts` entry, else its
 * `contact_fields`. Never both, because `contact_fields.name` may be the
 * organisation's name where a named contact exists.
 */
export function accountPrefill(
  domain: DotNetworkDomain | undefined,
  schema: RJSFSchema | null,
  account: Pick<User, 'name' | 'phoneNumber' | 'email'>,
): Record<string, string> {
  const fields = domain?.named_contacts?.[0] ?? domain?.contact_fields;
  const pairs = [
    [fields?.name, account.name],
    [fields?.phone, account.phoneNumber],
    [fields?.email, account.email],
  ];
  const prefill: Record<string, string> = {};
  for (const [field, value] of pairs) {
    if (field && value && schema?.properties?.[field]) prefill[field] = value;
  }
  return prefill;
}
