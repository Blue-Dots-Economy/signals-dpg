import type { DotNetworkDomain } from '@/engine/types';
import { storedPhone } from '@/components/auth/phone-input';
import type { User } from '@/lib/auth-api';
import { hasEmailShape } from '@/lib/email-shape';

/**
 * The contact a child signs in with, read from the profile's own contact fields
 * (`contact_fields`). A value that is also the parent's is sent only when every
 * value is: next to one of the child's own it would tie the child to the
 * parent's contact.
 */
export function childContact(
  domain: DotNetworkDomain | undefined,
  profile: Record<string, unknown>,
  parent: Pick<User, 'phoneNumber' | 'email'>,
): { phone?: string; email?: string } | undefined {
  const text = (field: string | undefined): string => {
    const value = field ? profile[field] : undefined;
    return typeof value === 'string' ? value.trim() : '';
  };
  const phone = storedPhone(text(domain?.contact_fields?.phone));
  const typedEmail = text(domain?.contact_fields?.email);
  const email = hasEmailShape(typedEmail) ? typedEmail : null;
  if (!phone && !email) return undefined;

  const ownPhone = phone !== null && phone !== storedPhone(parent.phoneNumber ?? '');
  const ownEmail = email !== null && email.toLowerCase() !== (parent.email ?? '').toLowerCase();
  const shared = !ownPhone && !ownEmail;
  return {
    ...(phone && (shared || ownPhone) ? { phone } : {}),
    ...(email && (shared || ownEmail) ? { email } : {}),
  };
}
