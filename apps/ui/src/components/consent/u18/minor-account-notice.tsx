import { useTranslation } from 'react-i18next';
import { ShieldAlert } from 'lucide-react';
import { Button } from '@/components/ui/button';

export interface MinorAccountNoticeProps {
  /**
   * Leaves for minor sign-up. Each page decides how: before an account exists
   * it only resets the form; after sign-in it ends the session first.
   */
  onRestart: () => void;
}

/**
 * Shown when the API refuses an account whose stored age is a minor's
 * (`MINOR_ACCOUNT`). A minor holds no account of their own, so they sign up
 * again as themselves, on a parent or guardian's account (#1111).
 */
export function MinorAccountNotice({ onRestart }: Readonly<MinorAccountNoticeProps>) {
  const { t } = useTranslation();
  return (
    <div className="flex flex-col gap-5" data-testid="minor-account-notice">
      <div className="flex items-start gap-3">
        <ShieldAlert className="mt-1 size-6 shrink-0 text-primary" aria-hidden="true" />
        <div>
          <h2 className="text-2xl font-bold text-foreground">
            {t('u18.minor_account_title', 'Sign up with a parent or guardian')}
          </h2>
          <p className="mt-2 text-sm text-muted-foreground">
            {t(
              'u18.minor_account_desc',
              'If you are 18 or under, you cannot have your own account. Sign up again as yourself with the help of a parent or guardian: they confirm it with a code.',
            )}
          </p>
        </div>
      </div>
      <Button type="button" onClick={onRestart} className="w-full">
        {t('u18.minor_account_restart', 'Sign up with a parent or guardian')}
      </Button>
    </div>
  );
}
