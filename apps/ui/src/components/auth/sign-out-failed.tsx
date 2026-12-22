import { useTranslation } from 'react-i18next';
import { Alert, AlertDescription } from '@/components/ui/alert';

/** The sign-out did not finish, so the old session is still live. */
export function SignOutFailed() {
  const { t } = useTranslation();
  return (
    <Alert variant="destructive" role="alert">
      <AlertDescription>{t('auth.sign_out_unfinished', "Sign-out didn't finish. Try again.")}</AlertDescription>
    </Alert>
  );
}
