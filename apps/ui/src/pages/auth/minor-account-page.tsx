import { useNavigate } from 'react-router-dom';
import { AuthShell } from '@/components/layout/auth-shell';
import { MinorAccountNotice } from '@/components/consent/u18/minor-account-notice';
import { leaveForMinorSignup } from '@/lib/minor-account';

/**
 * Where someone aged 18 or under lands once the API has refused their account
 * (`MINOR_ACCOUNT`, or a year of birth that makes them a minor). It needs no
 * session, so nothing signed-in can replace it.
 */
export function MinorAccountPage() {
  const navigate = useNavigate();

  return (
    <AuthShell>
      <div className="mx-auto max-w-md py-16">
        <MinorAccountNotice onRestart={() => void leaveForMinorSignup((to, opts) => void navigate(to, opts))} />
      </div>
    </AuthShell>
  );
}
