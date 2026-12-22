import { useNavigate } from 'react-router-dom';
import { AuthShell } from '@/components/layout/auth-shell';
import { MinorAccountNotice } from '@/components/consent/u18/minor-account-notice';
import { useAuthConfig } from '@/hooks/use-auth-config';
import { leaveForGuardianSignIn, leaveForMinorSignup } from '@/lib/minor-account';

/**
 * Where someone aged 18 or under lands once the API has refused their account
 * (`MINOR_ACCOUNT`, or a year of birth that makes them a minor). It needs no
 * session, so nothing signed-in can replace it.
 */
export function MinorAccountPage() {
  const navigate = useNavigate();
  const minorSignup = useAuthConfig().config?.minor_sessions_enabled === true;
  const go = (to: string, opts: { replace: boolean }) => void navigate(to, opts);

  return (
    <AuthShell>
      <div className="mx-auto max-w-md py-16">
        <MinorAccountNotice
          minorSignup={minorSignup}
          onRestart={() => void (minorSignup ? leaveForMinorSignup(go) : leaveForGuardianSignIn(go))}
        />
      </div>
    </AuthShell>
  );
}
