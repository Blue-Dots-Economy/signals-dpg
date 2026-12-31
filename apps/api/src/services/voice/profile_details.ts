import { E164_PATTERN, type NetworkConfigDocument } from '@dpg/schemas';
import { resolveTextSearchFields } from '@/utils/facet_guard';
import { isRecord } from './profile_rules';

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

/** Longest text search takes. */
const MAX_WORDS = 500;

/** The profile's public fields that search ranks on, as text. Undefined when it has none. */
export function searchableWords(
  config: NetworkConfigDocument,
  profile: { item_domain: string; item_type: string },
  details: Record<string, unknown>,
): string | undefined {
  const schema = config.domains.find((d) => d.id === profile.item_domain)?.item_schemas[profile.item_type];
  const properties = isRecord(schema?.properties) ? schema.properties : {};
  const words = resolveTextSearchFields(config, profile.item_domain, profile.item_type)
    .filter((name) => isRecord(properties[name]) && properties[name].vectorize === true)
    .flatMap((name) => details[name] ?? [])
    .filter((value) => typeof value === 'string')
    .join(', ')
    .slice(0, MAX_WORDS)
    .trim();
  return words === '' ? undefined : words;
}
