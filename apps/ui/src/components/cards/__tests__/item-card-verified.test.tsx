import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { ItemCard } from '../item-card';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (k: string, d?: string) => (typeof d === 'string' ? d : k) }) }));

describe('ItemCard Verified tag', () => {
  it('shows the tag only for a verified profile', () => {
    const { rerender } = render(<ItemCard schema={{ type: 'object', properties: {} }} data={{ name: 'Asha' }} verified />);
    expect(screen.getByText('verification.card_tag')).toBeInTheDocument();
    rerender(<ItemCard schema={{ type: 'object', properties: {} }} data={{ name: 'Asha' }} />);
    expect(screen.queryByText('verification.card_tag')).toBeNull();
  });
});
