import * as React from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { ShieldOff } from 'lucide-react';
import { useQueryClient } from '@tanstack/react-query';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipTrigger, TooltipContent } from '@/components/ui/tooltip';
import { apiErrorMessage } from '@/lib/api-error';
import { withdrawConsent } from '@/lib/consent-api';
import { queryKeys } from '@/lib/query-keys';
import { brandOrNull } from '@/lib/consent-gate';
import { withProfileDecision, type ProfileConsentDecisions } from '@/hooks/use-profile-consent-status';
import { useNetworkTheme } from '@/theme/theme-provider';
import type { Item } from '@/lib/item-api';

export interface WithdrawProfileConsentProps {
  profile: Item;
  disabled?: boolean;
  /** Called after the withdrawal so the owner's list refreshes. */
  onWithdrawn: () => void;
}

/**
 * Withdraws the profile's `profile_creation` consent (`POST /consent-records`
 * with `decision: withdrawn`). The API pauses the profile: hidden from search,
 * nothing deleted. Giving consent again is the way back.
 */
export function WithdrawProfileConsent({ profile, disabled = false, onWithdrawn }: Readonly<WithdrawProfileConsentProps>) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const { brand } = useNetworkTheme();
  const [open, setOpen] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const label = t('consent.withdraw_btn', 'Withdraw consent');

  const withdraw = async () => {
    setBusy(true);
    try {
      const b = brandOrNull(brand);
      await withdrawConsent({
        network: profile.item_network,
        ...(b ? { brand: b } : {}),
        category: 'profile_creation',
        item_id: profile.item_id,
      });
      // Marked withdrawn, not dropped: a dropped id reads as "never answered"
      // and home would prompt for consent again at once.
      queryClient.setQueryData<ProfileConsentDecisions>(queryKeys.profileConsent(profile.item_network), (prev) =>
        withProfileDecision(prev, profile.item_id, 'withdrawn'),
      );
      toast.success(t('consent.withdraw_done', 'Consent withdrawn — your profile is paused and hidden from the network.'));
      setOpen(false);
      onWithdrawn();
    } catch (err) {
      toast.error(apiErrorMessage(err, t, t('consent.withdraw_failed', 'Could not withdraw consent. Try again.')));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            type="button"
            data-testid="withdraw-consent"
            aria-label={label}
            className="flex h-6 w-6 items-center justify-center rounded text-muted-foreground hover:bg-sidebar-accent hover:text-foreground disabled:opacity-40"
            disabled={disabled || busy}
            onClick={(e) => { e.stopPropagation(); setOpen(true); }}
          >
            <ShieldOff className="h-3.5 w-3.5" />
          </button>
        </TooltipTrigger>
        <TooltipContent>{label}</TooltipContent>
      </Tooltip>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-h-[90dvh] overflow-y-auto" onClick={(e) => e.stopPropagation()}>
          <DialogHeader>
            <DialogTitle>{t('consent.withdraw_title', 'Withdraw consent for this profile?')}</DialogTitle>
            <DialogDescription>
              {t(
                'consent.withdraw_desc',
                'The profile is paused: it is hidden from the network and nothing is deleted. To show it again, give consent again.',
              )}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" disabled={busy} onClick={() => setOpen(false)}>
              {t('common.cancel', 'Cancel')}
            </Button>
            <Button variant="destructive" disabled={busy} onClick={() => { void withdraw(); }}>
              {t('consent.withdraw_confirm', 'Withdraw consent')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
