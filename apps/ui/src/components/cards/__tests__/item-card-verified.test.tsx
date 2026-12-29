import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { ItemCard } from '../item-card';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (k: string, d?: string) => (typeof d === 'string' ? d : k) }) }));

describe('ItemCard Verified tag', () => {
  it('shows the tag only for a verified profile', () => {
    const { rerender } = render(<ItemCard schema={{ type: 'object', properties: {} }} data={{ name: 'Asha' }} verified />);
    expect(screen.getByText('verification.status_verified')).toBeInTheDocument();
    rerender(<ItemCard schema={{ type: 'object', properties: {} }} data={{ name: 'Asha' }} />);
    expect(screen.queryByText('verification.status_verified')).toBeNull();
  });
});

describe('ItemCard per-detail ticks', () => {
  const schema = { type: 'object' as const, properties: { name: { type: 'string' as const, title: 'Name' }, city: { type: 'string' as const, title: 'City' } } };
  const cardConfig = { title_field: 'name', default_fields: ['name', 'city'] };

  it('ticks only the shown details that are verified', () => {
    render(<ItemCard schema={schema} cardConfig={cardConfig} data={{ name: 'Asha', city: 'Dharwad' }} verifiedFields={['city', 'phone']} />);
    expect(screen.getAllByTitle('verification.status_verified')).toHaveLength(1);
    expect(screen.getByText('Dharwad').closest('span')?.querySelector('[title="verification.status_verified"]')).not.toBeNull();
  });

  it('shows no tick when the list is missing', () => {
    render(<ItemCard schema={schema} cardConfig={cardConfig} data={{ name: 'Asha', city: 'Dharwad' }} />);
    expect(screen.queryByTitle('verification.status_verified')).toBeNull();
  });
});
