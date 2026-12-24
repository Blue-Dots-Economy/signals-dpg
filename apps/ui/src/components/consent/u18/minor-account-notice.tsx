import { useTranslation } from 'react-i18next';
import { ShieldAlert } from 'lucide-react';
import { Button } from '@/components/ui/button';

export interface MinorAccountNoticeProps {
  /**
   * Whether minor sign-up is on (`minor_sessions_enabled`). On: the person
   * signs up again as themselves on a parent or guardian's account (#1111).
   * Off: a parent or guardian signs in and creates the profile.
   */
  minorSignup: boolean;
  /**
   * Leaves for minor sign-up, or for the guardian's sign-in. Each page decides
   * how: before an account exists it only resets the form; after sign-in it
   * ends the session first.
   */
  onRestart: () => void;
  /** A sign-out is under way: the button waits. */
  busy?: boolean;
}

/**
 * Shown when someone aged 18 or under would hold an account of their own,
 * which they cannot (`MINOR_ACCOUNT`, or their year of birth).
 */
export function MinorAccountNotice({ minorSignup, onRestart, busy = false }: Readonly<MinorAccountNoticeProps>) {
  const { t } = useTranslation();
  const title = minorSignup
    ? t('u18.minor_signup_notice_title', 'Sign up with a parent or guardian')
    : t('u18.minor_account_title', 'A parent or guardian needs to sign in');
  const desc = minorSignup
    ? t(
        'u18.minor_signup_notice_desc',
        'If you are 18 or under, you cannot have your own account. Sign up again as yourself with the help of a parent or guardian: they confirm it with a code.',
      )
    : t(
        'u18.minor_account_desc',
        'If you are 18 or under, you cannot have your own account. Ask a parent or guardian to sign in with their own phone number or email. They can create your profile from their account.',
      );
  const action = minorSignup
    ? t('u18.minor_signup_notice_restart', 'Sign up with a parent or guardian')
    : t('u18.minor_account_restart', 'Sign in as a parent or guardian');
  return (
    <div className="flex flex-col gap-5" data-testid="minor-account-notice">
      <div className="flex items-start gap-3">
        <ShieldAlert className="mt-1 size-6 shrink-0 text-primary" aria-hidden="true" />
        <div>
          <h2 className="text-2xl font-bold text-foreground">{title}</h2>
          <p className="mt-2 text-sm text-muted-foreground">{desc}</p>
        </div>
      </div>
      <Button type="button" onClick={onRestart} disabled={busy} className="w-full">
        {action}
      </Button>
    </div>
  );
}
