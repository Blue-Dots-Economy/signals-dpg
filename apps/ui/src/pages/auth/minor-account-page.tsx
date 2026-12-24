import { AuthShell } from '@/components/layout/auth-shell';
import { MinorAccountNotice } from '@/components/consent/u18/minor-account-notice';
import { useAuthConfig } from '@/hooks/use-auth-config';
import { leaveForGuardianSignIn, leaveForMinorSignup } from '@/lib/minor-account';
import { useLeaveSignIn } from '@/hooks/use-leave-sign-in';
import { SignOutFailed } from '@/components/auth/sign-out-failed';

/**
 * Where someone aged 18 or under lands once the API has refused their account
 * (`MINOR_ACCOUNT`, or a year of birth that makes them a minor). It needs no
 * session, so nothing signed-in can replace it.
 */
export function MinorAccountPage() {
  const minorSignup = useAuthConfig().config?.minor_sessions_enabled === true;
  const leave = useLeaveSignIn(minorSignup ? leaveForMinorSignup : leaveForGuardianSignIn);

  return (
    <AuthShell>
      <div className="mx-auto max-w-md py-16">
        <MinorAccountNotice minorSignup={minorSignup} busy={leave.busy} onRestart={leave.run} />
        {leave.failed && (
          <div className="mt-4">
            <SignOutFailed />
          </div>
        )}
      </div>
    </AuthShell>
  );
}
