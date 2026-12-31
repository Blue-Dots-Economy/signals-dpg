import { E164_PATTERN, type NetworkConfigDocument } from '@dpg/schemas';

const EMAIL = /^\S+@\S+\.\S+$/;

/** Every phone is stored with its country code, so a bare number is not read as one. */
function holdsContact(value: unknown): boolean {
  if (typeof value === 'string') {
    const text = value.trim();
    return EMAIL.test(text) || E164_PATTERN.test(text.replace(/[\s()-]/g, ''));
  }
  return typeof value === 'object' && value !== null && Object.values(value).some(holdsContact);
}

/**
 * Profile fields a voice bot may have: never a phone number or an email
 * address. The caller's number is a claim, so a wrong one must not hand out a
 * way to reach someone. Drops the fields the domain declares as contact
 * details, and any other field that holds one.
 */
export function withoutContactFields(
  config: NetworkConfigDocument,
  domainId: string,
  state: Record<string, unknown>,
): Record<string, unknown> {
  const domain = config.domains.find((d) => d.id === domainId);
  const declared = new Set(
    [domain?.contact_fields, ...(domain?.named_contacts ?? [])].flatMap((entry) => [entry?.phone, entry?.email]),
  );
  return Object.fromEntries(
    Object.entries(state).filter(([field, value]) => !declared.has(field) && !holdsContact(value)),
  );
}
