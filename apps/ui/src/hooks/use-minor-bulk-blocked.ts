import { useAuth } from '@/contexts/auth-context';
import { useAuthConfig } from '@/hooks/use-auth-config';
import { isGuardianConsentRequiredDomain } from '@/lib/guardian-consent';
import type { Item } from '@/lib/item-api';
import type { DotNetworkSchema } from '@/engine/types';

/**
 * True when one of these profiles is a child's on a guardian-gated domain, the
 * guardian (the signed-in owner) gets codes by SMS, and the instance has bulk
 * turned off for children's profiles (#917): the UI then asks them to act one
 * request at a time instead of sending the batch. The API refuses it anyway.
 * The code goes to the owner's verified phone first, else their email; an
 * email-only owner keeps bulk.
 */
export function useMinorBulkBlocked(
  network: DotNetworkSchema | null | undefined,
  items: ReadonlyArray<Pick<Item, 'item_domain' | 'subject_is_minor'>>,
): boolean {
  const { config } = useAuthConfig();
  const { user } = useAuth();
  if (config?.minorBulkActionsEnabled !== false || !network) return false;
  const smsOwner = user?.phoneNumberVerified === true && !!user.phoneNumber;
  return (
    smsOwner &&
    items.some((i) => i.subject_is_minor === true && isGuardianConsentRequiredDomain(network, i.item_domain))
  );
}
