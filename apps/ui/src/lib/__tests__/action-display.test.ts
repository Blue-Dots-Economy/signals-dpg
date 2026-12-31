import { afterEach, describe, expect, it } from 'vitest';
import i18n from '@/i18n';
import { getActionDisplay } from '@/lib/action-display';

describe('getActionDisplay labels', () => {
  afterEach(async () => {
    await i18n.changeLanguage('en');
  });

  it('names a network action and a status in the current language', async () => {
    await i18n.changeLanguage('hi');
    expect(getActionDisplay('apply').label).toBe(i18n.t('actions.type_apply'));
    expect(getActionDisplay('apply').label).not.toBe('Apply');
    expect(getActionDisplay('accepted').label).toBe(i18n.t('actions.status_label_accepted'));
  });

  it('keeps English and title-cases an action the app has no text for', () => {
    expect(getActionDisplay('connect').label).toBe('Connect');
    expect(getActionDisplay('refer').label).toBe('Refer');
  });
});
