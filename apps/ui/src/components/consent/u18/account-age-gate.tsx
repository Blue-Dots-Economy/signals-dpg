import * as React from 'react';
import { useTranslation } from 'react-i18next';
import { DialogHeader, DialogTitle, DialogDescription } from '@/components/ui/dialog';
import { ResponsiveDialog } from '@/components/ui/responsive-dialog';
import { DobStep } from './dob-step';
import { MinorAccountNotice } from './minor-account-notice';

export interface AccountAgeGateProps {
  network: string;
  /** The year saved and the account holder is an adult. */
  onAdult: () => void;
  /**
   * Leaves the app so a parent or guardian can sign in. Also the way out for
   * someone who cannot get through the step (wrong account, outage).
   */
  onSignOut: () => void;
  /** Render inline instead of in a blocking dialog, for the sign-in pages. */
  inline?: boolean;
}

/**
 * Asks the signed-in account holder's year of birth once, on a domain where
 * profiles for children need a guardian. An adult carries on. Someone aged 18
 * or under cannot hold an account: the API ends the session on that answer and
 * refuses later sign-ins (`MINOR_ACCOUNT`), so this shows the notice to ask a
 * parent or guardian to sign in instead.
 */
export function AccountAgeGate({ network, onAdult, onSignOut, inline = false }: AccountAgeGateProps) {
  const { t } = useTranslation();
  const [minor, setMinor] = React.useState(false);

  const title = t('u18.step_title_dob', "When's your birthday?");
  const subtitle = t(
    'u18.account_age_subtitle',
    'We ask for your year of birth once. Anyone aged 18 or under needs a parent or guardian to sign in for them.',
  );

  const body = minor ? (
    <MinorAccountNotice onRestart={onSignOut} />
  ) : (
    <>
      <DobStep
        network={network}
        onResolved={(isMinor) => {
          if (isMinor) setMinor(true);
          else onAdult();
        }}
      />
      <div className="text-center">
        <button
          type="button"
          onClick={onSignOut}
          className="text-sm text-muted-foreground underline underline-offset-4 hover:text-foreground"
        >
          {t('u18.logout', 'Not you? Log out')}
        </button>
      </div>
    </>
  );

  if (inline) {
    return (
      <div className="flex flex-col gap-4">
        {!minor && (
          <div>
            <h2 className="text-2xl font-bold text-foreground">{title}</h2>
            <p className="mt-1 text-sm text-muted-foreground">{subtitle}</p>
          </div>
        )}
        {body}
      </div>
    );
  }

  return (
    <ResponsiveDialog
      open
      onOpenChange={() => {
        // Blocking: the year is needed before the account can act for a child.
      }}
      dismissible={false}
      showCloseButton={false}
      title={minor ? t('u18.minor_account_title', 'A parent or guardian needs to sign in') : title}
      contentClassName="max-w-lg"
      onInteractOutside={(e) => e.preventDefault()}
      onEscapeKeyDown={(e) => e.preventDefault()}
    >
      <div className="flex flex-col gap-4 overflow-y-auto p-6">
        {!minor && (
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription>{subtitle}</DialogDescription>
          </DialogHeader>
        )}
        {body}
      </div>
    </ResponsiveDialog>
  );
}
