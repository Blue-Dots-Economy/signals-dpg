import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { DomainCard } from '../domain-card';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (_k: string, d?: string, o?: { name?: string }) => (d ?? _k).replace('{{name}}', o?.name ?? ''),
  }),
}));

vi.mock('@/components/share/share-profile-button', () => ({
  ShareProfileButton: () => <button type="button">Share</button>,
}));

const schema = { type: 'object' as const, properties: { title: { type: 'string' as const } } };

describe('DomainCard exchange origin (R1.5)', () => {
  it('shows the globe badge, named "from <name>", in place of the Share button', () => {
    render(<DomainCard schema={schema} data={{ title: 'Driver' }} originExchangeName="Exchange B" />);

    expect(screen.getByRole('button', { name: 'from Exchange B' })).toBe(screen.getByTestId('exchange-origin'));
    expect(screen.queryByRole('button', { name: 'Share' })).not.toBeInTheDocument();
  });

  it('keeps the Share button for this exchange\'s own record', () => {
    render(<DomainCard schema={schema} data={{ title: 'Driver' }} />);

    expect(screen.queryByTestId('exchange-origin')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Share' })).toBeInTheDocument();
  });
});
