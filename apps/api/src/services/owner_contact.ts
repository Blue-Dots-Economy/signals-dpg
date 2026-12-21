import { readContact } from '@/services/accounts/account_store';

export interface OwnerOtpContact {
  contact: string;
  contactType: 'phone' | 'email';
  name: string | null;
}

/**
 * Where a guardian OTP goes for a minor's profile (#1095): the owner's own
 * verified sign-in contact, phone first. The owner is the guardian, so there is
 * no separately held guardian contact. Null when the owner has no verified one.
 */
export async function getOwnerOtpContact(ownerUserId: string): Promise<OwnerOtpContact | null> {
  const details = await readContact(ownerUserId);
  if (!details) return null;
  if (details.phone && details.phoneVerified) {
    return { contact: details.phone, contactType: 'phone', name: details.name };
  }
  if (details.email && details.emailVerified) {
    return { contact: details.email, contactType: 'email', name: details.name };
  }
  return null;
}
