import { afterEach, describe, it, expect } from 'vitest';
import i18n from '@/i18n';
import en from '@/i18n/locales/en.json';
import hi from '@/i18n/locales/hi.json';
import { TOURS } from '../tours';
import { driverLabels, stepKey, stepText, tourTitle, tourTitleKey } from '../tour-text';

const english: Record<string, string> = en;

afterEach(async () => {
  await i18n.changeLanguage('en');
});

describe('tour text', () => {
  // en.json is what translators work from. A step edited in tours.ts without
  // the same edit here would leave every other language describing the old step.
  it.each(TOURS)('en.json matches tours.ts for the $id tour', (tour) => {
    expect(english[tourTitleKey(tour.id)]).toBe(tour.title);
    tour.steps.forEach((step, i) => {
      expect(english[stepKey(tour.id, i, 'title')], `${tour.id} step ${i} title`).toBe(step.title);
      expect(english[stepKey(tour.id, i, 'description')], `${tour.id} step ${i} description`).toBe(step.description);
    });
  });

  it("plays a tour in the user's language", async () => {
    await i18n.changeLanguage('hi');
    const welcome = TOURS.find((t) => t.id === 'welcome');
    if (!welcome) throw new Error('welcome tour missing');
    const strings: Record<string, string> = hi;
    expect(tourTitle(welcome)).toBe(strings[tourTitleKey('welcome')]);
    expect(stepText(welcome, 0).description).toBe(strings[stepKey('welcome', 0, 'description')]);
    expect(driverLabels().nextBtnText).toBe(strings['guide.next']);
  });

  it('leaves the Driver.js progress placeholders for Driver.js to fill', () => {
    expect(driverLabels().progressText).toBe('{{current}} of {{total}}');
  });
});
