import { useNavigate } from 'react-router-dom';
import { useAuth } from '@/contexts/auth-context';
import { useAuthConfig } from '@/hooks/use-auth-config';
import { leaveForMinorSignup, MINOR_ACCOUNT_PATH } from '@/lib/minor-account';

/**
 * What to do once the account holder's own age is found to be 18 or under
 * (`422 U18_NOT_ALLOWED` on their own age). Forgets the session here, with no
 * "session expired" redirect.
 *
 * - Minor sessions off: the API ended the session when it refused the age, so
 *   the minor notice (a page that needs no session) says why.
 * - Minor sessions on: the API keeps the session, so it is ended on the server
 *   and at Keycloak before minor sign-up opens. A sign-out that did not finish
 *   lands on the notice, which retries.
 */
export function useLeaveAsMinor(): () => void {
  const navigate = useNavigate();
  const { endLocalSession } = useAuth();
  const minorSessions = useAuthConfig().config?.minor_sessions_enabled === true;
  return () => {
    endLocalSession();
    if (!minorSessions) {
      void navigate(MINOR_ACCOUNT_PATH, { replace: true });
      return;
    }
    void leaveForMinorSignup().then((ok) => {
      if (!ok) void navigate(MINOR_ACCOUNT_PATH, { replace: true });
    });
  };
}
