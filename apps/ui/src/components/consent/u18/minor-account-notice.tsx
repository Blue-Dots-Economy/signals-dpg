import { useTranslation } from 'react-i18next';
import { ShieldAlert } from 'lucide-react';
import { Button } from '@/components/ui/button';

export interface MinorAccountNoticeProps {
  /**
   * Starts sign-in again so a parent or guardian can use their own phone or
   * email. Each page decides how: before an account exists it only resets the
   * form; after sign-in it ends the session.
   */
  onRestart: () => void;
}

/**
 * Shown to anyone aged 18 or under who tries to sign in or sign up. A minor
 * holds no account: a parent or guardian signs in and creates the profile
 * (`MINOR_ACCOUNT` from the API).
 */
export function MinorAccountNotice({ onRestart }: Readonly<MinorAccountNoticeProps>) {
  const { t } = useTranslation();
  return (
    <div className="flex flex-col gap-5" data-testid="minor-account-notice">
      <div className="flex items-start gap-3">
        <ShieldAlert className="mt-1 size-6 shrink-0 text-primary" aria-hidden="true" />
        <div>
          <h2 className="text-2xl font-bold text-foreground">
            {t('u18.minor_account_title', 'A parent or guardian needs to sign in')}
          </h2>
          <p className="mt-2 text-sm text-muted-foreground">
            {t(
              'u18.minor_account_desc',
              'If you are 18 or under, you cannot have your own account. Ask a parent or guardian to sign in with their own phone number or email. They can create your profile from their account.',
            )}
          </p>
        </div>
      </div>
      <Button type="button" onClick={onRestart} className="w-full">
        {t('u18.minor_account_restart', 'Sign in as a parent or guardian')}
      </Button>
    </div>
  );
}
