import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { ShieldAlert } from 'lucide-react';
import { AuthShell } from '@/components/layout/auth-shell';
import { Button } from '@/components/ui/button';
import { codeMessage } from '@/lib/api-error';
import { leaveForGuardianSignIn } from '@/lib/minor-account';

/**
 * A child signed in as themselves after minor sessions were turned off
 * (#1111). Every route refuses the session, so the only way on is to end it,
 * here and at Keycloak (whose live session would sign the child straight back
 * in), and sign in as the parent or guardian.
 */
export function MinorSessionsOffPage() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  return (
    <AuthShell>
      <div className="mx-auto flex max-w-md flex-col gap-5 py-16">
        <div className="flex items-start gap-3">
          <ShieldAlert className="mt-1 size-6 shrink-0 text-primary" aria-hidden="true" />
          <div>
            <h2 className="text-2xl font-bold text-foreground">
              {t('minor_sessions_off.title', 'A parent or guardian needs to sign in')}
            </h2>
            <p className="mt-2 text-sm text-muted-foreground">{codeMessage('MINOR_SESSIONS_DISABLED', t)}</p>
          </div>
        </div>
        <Button
          type="button"
          className="w-full"
          onClick={() => void leaveForGuardianSignIn((to, opts) => void navigate(to, opts))}
        >
          {t('u18.guardian_sign_in', 'Sign in as a parent or guardian')}
        </Button>
      </div>
    </AuthShell>
  );
}
