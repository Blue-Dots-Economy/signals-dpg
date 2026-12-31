import i18n from '@/i18n';
import type { GuideTour } from './tours';

/**
 * A tour's text in the user's language. `tours.ts` holds the English, which is
 * also the fallback; translations live under `guide.<tourId>.*` in the locale
 * files. A step's key carries its index, so a test keeps en.json in step with
 * `tours.ts` (see `tour-text.test.ts`).
 */
export const tourTitleKey = (tourId: string): string => `guide.${tourId}.title`;
export const stepKey = (tourId: string, index: number, part: 'title' | 'description'): string =>
  `guide.${tourId}.step${index}.${part}`;

export function tourTitle(tour: GuideTour): string {
  return i18n.t(tourTitleKey(tour.id), { defaultValue: tour.title });
}

export function stepText(tour: GuideTour, index: number): { title: string; description: string } {
  const step = tour.steps[index];
  return {
    title: i18n.t(stepKey(tour.id, index, 'title'), { defaultValue: step?.title ?? '' }),
    description: i18n.t(stepKey(tour.id, index, 'description'), { defaultValue: step?.description ?? '' }),
  };
}

/** Driver.js button and progress labels. */
export function driverLabels(): { nextBtnText: string; prevBtnText: string; doneBtnText: string; progressText: string } {
  return {
    nextBtnText: i18n.t('guide.next', { defaultValue: 'Next' }),
    prevBtnText: i18n.t('guide.prev', { defaultValue: 'Back' }),
    doneBtnText: i18n.t('guide.done', { defaultValue: 'Done' }),
    // Driver.js fills these two placeholders itself, so i18next must leave them.
    progressText: i18n.t('guide.progress', {
      defaultValue: '{{current}} of {{total}}',
      interpolation: { skipOnVariables: true },
      current: '{{current}}',
      total: '{{total}}',
    }),
  };
}
