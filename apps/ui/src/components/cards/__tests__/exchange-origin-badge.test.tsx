import { describe, it, expect, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ExchangeOriginBadge } from '../exchange-origin-badge';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (_k: string, d?: string, o?: { name?: string }) => (d ?? _k).replace('{{name}}', o?.name ?? ''),
  }),
}));

describe('ExchangeOriginBadge (R1.5)', () => {
  it('is a globe icon named "from <exchange>", with no visible text until shown', () => {
    render(<ExchangeOriginBadge exchange="exchange-a.local" />);

    const badge = screen.getByRole('button', { name: 'from exchange-a.local' });
    expect(badge.querySelector('svg')).not.toBeNull();
    expect(badge).not.toHaveTextContent('from exchange-a.local');
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
  });

  it('shows "from <exchange>" on hover', async () => {
    const user = userEvent.setup();
    render(<ExchangeOriginBadge exchange="exchange-a.local" />);

    await user.hover(screen.getByRole('button', { name: 'from exchange-a.local' }));

    expect(await screen.findByRole('tooltip')).toHaveTextContent('from exchange-a.local');
  });

  it('toggles the text on tap, for touch screens, without reaching the card', async () => {
    const onCardClick = vi.fn();
    render(
      // eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions
      <div onClick={onCardClick}>
        <ExchangeOriginBadge exchange="exchange-a.local" />
      </div>,
    );
    const badge = screen.getByRole('button', { name: 'from exchange-a.local' });
    const tap = () => act(async () => {
      fireEvent.pointerDown(badge, { pointerType: 'touch' });
      fireEvent.pointerUp(badge, { pointerType: 'touch' });
      fireEvent.click(badge);
    });

    await tap();
    expect(screen.getByRole('tooltip')).toHaveTextContent('from exchange-a.local');
    await tap();
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
    expect(onCardClick).not.toHaveBeenCalled();
  });
});
