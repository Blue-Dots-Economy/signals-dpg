import { useTranslation } from 'react-i18next';
import { DialogHeader, DialogTitle, DialogDescription } from '@/components/ui/dialog';
import { ResponsiveDialog } from '@/components/ui/responsive-dialog';
import { DobStep } from './dob-step';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '@/contexts/auth-context';
import { useAuthConfig } from '@/hooks/use-auth-config';
import { leaveForMinorSignup, MINOR_ACCOUNT_PATH } from '@/lib/minor-account';

export interface AccountAgeGateProps {
  /** The signed-in account the age is recorded on. */
  accountId: string;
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
 * or under cannot hold an account, so they go to minor sign-up (#1111), where
 * they sign up as themselves on a parent or guardian's account. Where minor
 * sign-up is off they see the notice asking a parent or guardian to sign in.
 */
export function AccountAgeGate({ accountId, onAdult, onSignOut, inline = false }: Readonly<AccountAgeGateProps>) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { endLocalSession } = useAuth();

  const title = t('u18.step_title_year', 'What is your year of birth?');
  const minorSignup = useAuthConfig().config?.minor_sessions_enabled === true;
  const subtitle = minorSignup
    ? t(
        'u18.account_age_subtitle_minor_signup',
        'We ask for your year of birth once. Anyone aged 18 or under signs up with a parent or guardian instead.',
      )
    : t(
        'u18.account_age_subtitle',
        'We ask for your year of birth once. Anyone aged 18 or under needs a parent or guardian to sign in for them.',
      );

  const body = (
    <>
      <DobStep
        accountId={accountId}
        onResolved={(isMinor) => {
          if (!isMinor) {
            onAdult();
            return;
          }
          // Forget the session here with no "session expired" redirect. With
          // minor sign-up on, end it on the server and at Keycloak and open
          // minor sign-up; otherwise a page that needs no session keeps the
          // reason on screen and offers the sign-out.
          endLocalSession();
          // A sign-out that did not finish lands on the notice, which retries.
          if (!minorSignup) void navigate(MINOR_ACCOUNT_PATH, { replace: true });
          else
            void leaveForMinorSignup().then((ok) => {
              if (!ok) void navigate(MINOR_ACCOUNT_PATH, { replace: true });
            });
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
        <div>
          <h2 className="text-2xl font-bold text-foreground">{title}</h2>
          <p className="mt-1 text-sm text-muted-foreground">{subtitle}</p>
        </div>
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
      title={title}
      contentClassName="max-w-lg"
      onInteractOutside={(e) => e.preventDefault()}
      onEscapeKeyDown={(e) => e.preventDefault()}
    >
      <div className="flex flex-col gap-4 overflow-y-auto p-6">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{subtitle}</DialogDescription>
        </DialogHeader>
        {body}
      </div>
    </ResponsiveDialog>
  );
}
