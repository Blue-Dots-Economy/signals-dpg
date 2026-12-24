import { BrowserRouter, Routes, Route, Navigate } from 'react-router-dom';
import { Toaster } from 'sonner';
import { RequireAuth } from '@/components/auth/require-auth';
import { WrongPortalToast } from '@/components/auth/wrong-portal-toast';
import { GuardianCodeHost } from '@/components/auth/guardian-code-host';
import { AccountGateHost } from '@/components/consent/account-gate-host';
import { AuthProvider } from '@/contexts/auth-context';
import { NetworkThemeProvider } from '@/theme/theme-provider';
import { ThemeModeProvider } from '@/theme/mode-provider';
import { HomePage } from './pages/home-page';
import { ProfileFormPage } from './pages/profile-form-page';
import { LoginPage } from './pages/auth/login-page';
import { OtpPage } from './pages/auth/otp-page';
import { OidcCallbackPage } from './pages/auth/oidc-callback-page';
import { MinorAccountPage } from './pages/auth/minor-account-page';
import { MinorSessionsOffPage } from './pages/auth/minor-sessions-off-page';
import { MINOR_ACCOUNT_PATH, MINOR_SESSIONS_OFF_PATH } from './lib/minor-account';
import { WhoIsUsingPage } from './pages/auth/who-is-using-page';
import { WHO_IS_USING_PATH } from './lib/who-is-using';
import { MyActionsPage } from './pages/my-actions-page';
import { LegalPage } from './pages/legal/legal-page';
import { PublicProfilePage } from './pages/public-profile-page';

export function App() {
  return (
    <AuthProvider>
      <BrowserRouter>
       <ThemeModeProvider>
        <NetworkThemeProvider>
          <Toaster
            position="top-center"
            richColors
            closeButton
            offset={20}
            toastOptions={{ duration: 5000 }}
          />
          {/* Reports a domain-gate bounce that survived the Keycloak logout
              redirect. Mounted outside <Routes> so it does not depend on the
              post-logout landing route. */}
          <WrongPortalToast />
          {/* Collects the guardian's code for a child's own session (#1111). */}
          <GuardianCodeHost />
          {/* Year of birth and terms/privacy for every signed-in page (#1061). */}
          <AccountGateHost />
          <Routes>
            <Route path="/" element={<HomePage />} />
            <Route path="/profile/new" element={<RequireAuth><ProfileFormPage /></RequireAuth>} />
            <Route path="/profile/:id/edit" element={<RequireAuth><ProfileFormPage /></RequireAuth>} />
            <Route path="/auth/login" element={<LoginPage />} />
            <Route path="/auth/otp" element={<OtpPage />} />
            {/* Keycloak redirect target. */}
            <Route path="/auth/callback" element={<OidcCallbackPage />} />
            <Route path={MINOR_ACCOUNT_PATH} element={<MinorAccountPage />} />
            <Route path={MINOR_SESSIONS_OFF_PATH} element={<MinorSessionsOffPage />} />
            <Route path={WHO_IS_USING_PATH} element={<WhoIsUsingPage />} />
            <Route path="/legal" element={<LegalPage />} />
            {/* Links already shared over SMS and email; they redirect to the
                matching section of /legal. */}
            <Route path="/privacy" element={<Navigate to="/legal#privacy" replace />} />
            <Route path="/terms" element={<Navigate to="/legal#terms" replace />} />
            <Route path="/public/:network/:domain/:itemType/:itemId" element={<PublicProfilePage />} />
            <Route path="/my-actions" element={<RequireAuth><MyActionsPage /></RequireAuth>} />
            <Route path="/my-actions/*" element={<RequireAuth><MyActionsPage /></RequireAuth>} />
          </Routes>
        </NetworkThemeProvider>
       </ThemeModeProvider>
      </BrowserRouter>
    </AuthProvider>
  );
}
