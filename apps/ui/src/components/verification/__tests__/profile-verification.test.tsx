import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import {
  buildVerificationFormContext,
  ProfileVerificationIcon,
  ProfileVerificationPill,
  VerificationBanner,
  focusFormField,
} from '../profile-verification';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, vars?: { fields?: string }) => (vars?.fields ? `${key}:${vars.fields}` : key) }),
}));

const view: { verified_fields: string[]; pending_recheck: string[]; missing_required: string[] } = { verified_fields: [], pending_recheck: [], missing_required: [] };
const verified = { ...view, status: 'verified' as const, verified_fields: ['name'] };
const pending = { ...view, status: 'pending' as const };
const notApplicable = { ...view, status: 'not_applicable' as const };

describe('profile verification UI', () => {
  it('shows the pill for verified and pending, and nothing otherwise', () => {
    const { rerender, container } = render(<ProfileVerificationPill verification={verified} />);
    expect(screen.getByText('verification.status_verified')).toBeInTheDocument();
    rerender(<ProfileVerificationPill verification={pending} />);
    expect(screen.getByText('verification.status_pending')).toBeInTheDocument();
    rerender(<ProfileVerificationPill verification={notApplicable} />);
    expect(container.firstChild).toBeNull();
    rerender(<ProfileVerificationPill verification={undefined} />);
    expect(container.firstChild).toBeNull();
  });

  it('gives the side-menu icon a title and screen-reader text', () => {
    const { rerender, container } = render(<ProfileVerificationIcon verification={verified} />);
    expect(screen.getByTitle('verification.status_verified')).toBeInTheDocument();
    rerender(<ProfileVerificationIcon verification={pending} />);
    expect(screen.getByTitle('verification.status_pending')).toHaveTextContent('verification.status_pending');
    rerender(<ProfileVerificationIcon verification={notApplicable} />);
    expect(container.firstChild).toBeNull();
  });

  describe('status banner', () => {
    const banner = (verification: typeof pending | typeof verified | undefined, onGoToField = vi.fn()) =>
      render(
        <VerificationBanner
          verification={verification}
          requiredFields={['name', 'phone']}
          labelOf={(field) => field.toUpperCase()}
          onGoToField={onGoToField}
        />,
      );

    it('names each empty required detail with a way to go to it', () => {
      const onGoToField = vi.fn();
      banner({ ...pending, missing_required: ['phone'], pending_recheck: ['name'] }, onGoToField);
      expect(screen.getByRole('note')).toHaveTextContent('verification.waiting_desc_missing');
      fireEvent.click(screen.getByRole('button', { name: 'PHONE verification.go_to_field' }));
      expect(onGoToField).toHaveBeenCalledWith('phone');
    });

    it('says a changed required detail keeps the profile pending', () => {
      banner({ ...pending, pending_recheck: ['phone'] });
      expect(screen.getByRole('note')).toHaveTextContent('verification.sent_title');
      expect(screen.getByRole('note')).toHaveTextContent('verification.sent_desc:PHONE verification.sent_desc_required');
    });

    it('leaves out the pending sentence for an optional detail on a verified profile', () => {
      banner({ ...verified, pending_recheck: ['email'] });
      expect(screen.getByRole('note')).toHaveTextContent('verification.sent_desc:EMAIL');
      expect(screen.getByRole('note')).not.toHaveTextContent('verification.sent_desc_required');
    });

    it('shows the waiting text while pending, and nothing once verified or off', () => {
      const { container, rerender } = banner(pending);
      expect(screen.getByRole('note')).toHaveTextContent('verification.waiting_desc_ticks');
      rerender(<VerificationBanner verification={verified} requiredFields={[]} labelOf={String} onGoToField={vi.fn()} />);
      expect(container.firstChild).toBeNull();
      rerender(<VerificationBanner verification={notApplicable} requiredFields={[]} labelOf={String} onGoToField={vi.fn()} />);
      expect(container.firstChild).toBeNull();
    });
  });

  it('focuses the field, or the first input inside a widget whose id only starts with it', () => {
    Element.prototype.scrollIntoView = vi.fn();
    render(
      <>
        <input id="root_name" aria-label="name" />
        <div id="root_phone_wrapper">
          <input aria-label="phone" />
        </div>
      </>,
    );
    focusFormField('name');
    expect(document.activeElement).toBe(screen.getByLabelText('name'));
    focusFormField('phone');
    expect(document.activeElement).toBe(screen.getByLabelText('phone'));
    focusFormField('missing');
    expect(document.activeElement).toBe(screen.getByLabelText('phone'));
  });

  it('focuses the field row itself when it holds nothing focusable', () => {
    Element.prototype.scrollIntoView = vi.fn();
    render(<div id="root_city_row" data-testid="row" />);
    focusFormField('city');
    expect(document.activeElement).toBe(screen.getByTestId('row'));
    expect(screen.getByTestId('row').tabIndex).toBe(-1);
  });

  it('builds the form context from the settings and the saved values', () => {
    const settings = { enabled: true as const, level: 'verification' as const, bulk_upload_confirmation: 'mandatory' as const, fields: { required: ['name'], optional: [] } };
    expect(buildVerificationFormContext(null, verified, { name: 'A' })).toBeUndefined();
    expect(buildVerificationFormContext(settings, verified, { name: 'A', age: 3 })).toEqual({ requiredFields: ['name'], verifiedValues: { name: 'A' }, pendingRecheck: [], profilePending: false });
    expect(buildVerificationFormContext(settings, undefined, undefined)).toEqual({ requiredFields: ['name'], verifiedValues: {}, pendingRecheck: [], profilePending: false });
  });
});
