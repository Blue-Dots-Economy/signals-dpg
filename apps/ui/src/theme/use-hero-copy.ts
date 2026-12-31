import { useTranslation } from 'react-i18next';
import { useNetworkTheme } from '@/theme/theme-provider';

export interface HeroCopy {
  portalLabel: string;
  taglineLead: string;
  taglineHighlight: string;
  taglineTail: string;
  subline: string;
}

/**
 * The network's hero text in the user's language: `hero.<networkId>.*` keys,
 * with the theme's English strings as the fallback.
 */
export function useHeroCopy(): HeroCopy {
  const { theme, themeId } = useNetworkTheme();
  const { t } = useTranslation();
  return {
    portalLabel: t(`hero.${themeId}.portal_label`, { defaultValue: theme.portalLabel }),
    taglineLead: t(`hero.${themeId}.tagline_lead`, { defaultValue: theme.tagline.lead }),
    taglineHighlight: t(`hero.${themeId}.tagline_highlight`, { defaultValue: theme.tagline.highlight }),
    taglineTail: t(`hero.${themeId}.tagline_tail`, { defaultValue: theme.tagline.tail ?? '' }),
    subline: t(`hero.${themeId}.subline`, { defaultValue: theme.subline }),
  };
}
