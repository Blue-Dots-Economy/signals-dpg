import { describe, it, expect, vi } from 'vitest';
import { render, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { GuideTour } from '../tours';

const navigate = vi.fn();
vi.mock('react-router-dom', async (orig) => ({
  ...(await orig<typeof import('react-router-dom')>()),
  useNavigate: () => navigate,
}));

const auth = vi.hoisted(() => ({
  state: { isAuthenticated: false, user: null as null | { id: string; sessionScope?: { identity_id: string } } },
}));
vi.mock('@/contexts/auth-context', () => ({ useAuth: () => auth.state }));

const markTourSeen = vi.fn();
const runTour = vi.fn(async (_tour: GuideTour) => {});
vi.mock('../run-tour', () => ({
  runTour: (t: GuideTour) => runTour(t),
  isTourRunning: () => false,
  hasSeenTour: () => false,
  markTourSeen: (id: string, userId?: string) => markTourSeen(id, userId),
}));

const myActionsTour: GuideTour = {
  id: 'my-actions',
  title: 'My actions',
  path: '/my-actions',
  matches: (p) => p === '/my-actions',
  steps: [],
};
vi.mock('../tours', () => ({
  TOURS: [myActionsTour],
  findTour: (id: string) => (id === myActionsTour.id ? myActionsTour : undefined),
}));

const { GuideButton } = await import('../guide-button');

describe('GuideButton ?tour= deep link', () => {
  it('opens the tour’s own page when the link points at a tour for another page', async () => {
    render(
      <MemoryRouter initialEntries={['/?tour=my-actions']}>
        <GuideButton />
      </MemoryRouter>,
    );

    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/my-actions', { replace: true }));
    expect(runTour).toHaveBeenCalledWith(myActionsTour);
  });
});

describe('GuideButton — seen tours per person (#1111)', () => {
  it("a child signed in as themselves records tours under their own identity, not the account's", async () => {
    auth.state = { isAuthenticated: true, user: { id: 'acct-1', sessionScope: { identity_id: 'c-1' } } };
    render(
      <MemoryRouter initialEntries={['/?tour=my-actions']}>
        <GuideButton />
      </MemoryRouter>,
    );
    await waitFor(() => expect(markTourSeen).toHaveBeenCalledWith('my-actions', 'c-1'));
    auth.state = { isAuthenticated: false, user: null };
  });
});
