import { describe, it, expect } from 'vitest';
import { extractSections } from '@/pages/legal/legal-sections';

describe('extractSections', () => {
  it('pulls level-2 and level-3 headings in document order', () => {
    const md = '## Privacy Policy\nintro\n### What we collect\nbody\n### Retention\nbody';
    expect(extractSections(md)).toEqual([
      { id: 'privacy-policy', heading: 'Privacy Policy', level: 2 },
      { id: 'what-we-collect', heading: 'What we collect', level: 3 },
      { id: 'retention', heading: 'Retention', level: 3 },
    ]);
  });

  it('ignores headings inside fenced code blocks', () => {
    const md = '## Real\n```\n## Not a heading\n```\n### Also real';
    expect(extractSections(md).map((s) => s.heading)).toEqual(['Real', 'Also real']);
  });

  it('deduplicates colliding ids when a single document repeats a heading', () => {
    const md = '### Grievances\na\n### Grievances\nb';
    expect(extractSections(md).map((s) => s.id)).toEqual(['grievances', 'grievances-2']);
  });

  it('keeps Kannada and Odia headings, vowel signs included, as non-empty ids', () => {
    const md = '## ಗೌಪ್ಯತಾ ನೀತಿ\na\n### ଗୋପନୀୟତା ନୀତି (୨୦୨୬)\nb';
    expect(extractSections(md).map((s) => s.id)).toEqual(['ಗೌಪ್ಯತಾ-ನೀತಿ', 'ଗୋପନୀୟତା-ନୀତି-୨୦୨୬']);
  });

  it('keeps English ids unchanged', () => {
    const md = "## 1. Who we are & what's covered\n### Data (PII) retention";
    expect(extractSections(md).map((s) => s.id)).toEqual(['1-who-we-are-what-s-covered', 'data-pii-retention']);
  });

  it('returns an empty list for content with no headings', () => {
    expect(extractSections('Just a sentence.')).toEqual([]);
  });
});
