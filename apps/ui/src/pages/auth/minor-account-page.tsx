import { useNavigate } from 'react-router-dom';
import { AuthShell } from '@/components/layout/auth-shell';
import { MinorAccountNotice } from '@/components/consent/u18/minor-account-notice';
import { endBffSession } from '@/lib/bff-session';

/**
 * Where someone aged 18 or under lands once the API has refused their account
 * (`MINOR_ACCOUNT`, or a year of birth that makes them a minor). It needs no
 * session, so nothing signed-in can replace it.
 */
export function MinorAccountPage() {
  const navigate = useNavigate();

  // Ending the single sign-on session too lets a parent or guardian sign in
  // with their own phone or email, rather than the child being signed straight
  // back in. `endBffSession` navigates to Keycloak itself when it can.
  const restart = async (): Promise<void> => {
    try {
      if (await endBffSession()) return;
    } catch {
      // Fall through to the login page.
    }
    void navigate('/auth/login', { replace: true });
  };

  return (
    <AuthShell>
      <div className="mx-auto max-w-md py-16">
        <MinorAccountNotice onRestart={() => void restart()} />
      </div>
    </AuthShell>
  );
}
