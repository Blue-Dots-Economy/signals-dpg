import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import {
  buildVerificationFormContext,
  PendingVerificationNote,
  ProfileVerificationIcon,
  ProfileVerificationPill,
} from '../profile-verification';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

const verified = { status: 'verified' as const, verified_fields: ['name'] };
const pending = { status: 'pending' as const, verified_fields: [] };
const notApplicable = { status: 'not_applicable' as const, verified_fields: [] };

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

  it('shows the pending note only while pending', () => {
    const { rerender, container } = render(<PendingVerificationNote verification={pending} />);
    expect(screen.getByRole('note')).toHaveTextContent('verification.pending_title');
    rerender(<PendingVerificationNote verification={verified} />);
    expect(container.firstChild).toBeNull();
  });

  it('builds the form context from the settings and the saved values', () => {
    const settings = { enabled: true as const, level: 'verification' as const, bulk_upload_confirmation: 'mandatory' as const, fields: { required: ['name'], optional: [] } };
    expect(buildVerificationFormContext(null, verified, { name: 'A' })).toBeUndefined();
    expect(buildVerificationFormContext(settings, verified, { name: 'A', age: 3 })).toEqual({ requiredFields: ['name'], verifiedValues: { name: 'A' } });
    expect(buildVerificationFormContext(settings, undefined, undefined)).toEqual({ requiredFields: ['name'], verifiedValues: {} });
  });
});
