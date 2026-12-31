import { afterEach, describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import i18n from '@/i18n';
import hi from '@/i18n/locales/hi.json';
import { BrandHero } from '@/components/layout/brand-hero';

vi.mock('@/theme/theme-provider', async () => {
  const { resolveTheme } = await import('@/theme/network-themes');
  return {
    useNetworkTheme: () => ({ themeId: 'blue_dot', theme: resolveTheme('blue_dot'), brand: 'standard' }),
  };
});

afterEach(async () => {
  await i18n.changeLanguage('en');
});

describe('BrandHero', () => {
  it("shows the network's tagline and subline in the user's language", async () => {
    await i18n.changeLanguage('hi');
    render(<BrandHero />);
    expect(screen.getByText(hi['hero.blue_dot.subline'])).toBeTruthy();
    expect(screen.getByText(hi['hero.blue_dot.tagline_highlight'])).toBeTruthy();
  });
});
