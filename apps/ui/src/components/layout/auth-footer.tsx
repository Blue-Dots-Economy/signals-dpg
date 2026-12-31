import { Link } from 'react-router-dom';
import { Trans, useTranslation } from 'react-i18next';
import { useNetworkTheme } from '@/theme/theme-provider';

const LINK_CLASS = 'text-primary font-medium underline underline-offset-2 hover:opacity-80';

export function AuthFooter() {
  const { theme, themeId } = useNetworkTheme();
  const { t } = useTranslation();

  return (
    <footer className="px-6 pb-6 pt-4 sm:px-10 lg:px-14 text-xs text-muted-foreground">
      <p className="mb-3">
        <Trans
          i18nKey="auth.footer_agree"
          components={{
            // Both documents live on one page; the fragment is what picks
            // the section. `/privacy` still works — it redirects here.
            privacy: <Link to="/legal#privacy" className={LINK_CLASS} />,
            terms: <Link to="/legal#terms" className={LINK_CLASS} />,
          }}
        />
      </p>
      <div className="flex items-center">
        <span>{t(`hero.${themeId}.invite_line`, { defaultValue: theme.inviteLine })}</span>
      </div>
    </footer>
  );
}
