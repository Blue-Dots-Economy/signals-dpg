import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { ariaDescribedByIds, type FieldTemplateProps } from '@rjsf/utils';
import CustomFieldTemplate from '../custom-field-template';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

const VERIFIED_VALUES = { name: 'Ganga  Devi', skills: ['b', 'a'], address: { city: 'Pune', pin: '411001' }, email: 'g@x.in' };

function renderField(id: string, formData: unknown, formContext: unknown = { verification: { requiredFields: ['name'], verifiedValues: VERIFIED_VALUES } }) {
  const props = {
    id,
    label: id,
    children: <input aria-label={id} aria-describedby={ariaDescribedByIds(id)} />,
    displayLabel: true,
    rawErrors: [],
    schema: { type: 'string' },
    uiSchema: {},
    formData,
    registry: {
      formContext,
      templates: { WrapIfAdditionalTemplate: ({ children }: { children: React.ReactNode }) => <div>{children}</div> },
    },
  } as unknown as FieldTemplateProps;
  return render(<CustomFieldTemplate {...props} />);
}

describe('CustomFieldTemplate verification', () => {
  it('shows nothing extra without a verification context', () => {
    renderField('root_name', 'Ganga', {});
    expect(screen.queryByText('verification.required_label')).toBeNull();
    expect(screen.queryByText('verification.status_verified')).toBeNull();
  });

  it('labels a required field and ticks an unchanged verified value, ignoring spacing and case', () => {
    renderField('root_name', ' ganga devi ');
    expect(screen.getByText('verification.required_label')).toBeTruthy();
    expect(screen.getByText('verification.status_verified')).toBeTruthy();
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('warns with the required copy when a required verified field changes', () => {
    const { container } = renderField('root_name', 'Gangamma');
    expect(container.querySelector('output')?.textContent).toBe('verification.edit_warning_required');
    expect(screen.queryByText('verification.status_verified')).toBeNull();
  });

  it('does not say a required change will show Pending when the profile already shows Pending', () => {
    const ctx = { verification: { requiredFields: ['name'], verifiedValues: VERIFIED_VALUES, profilePending: true } };
    const required = renderField('root_name', 'Gangamma', ctx);
    expect(required.container.querySelector('output')).toBeNull();
    required.unmount();
    const optional = renderField('root_email', 'new@x.in', ctx);
    expect(optional.container.querySelector('output')?.textContent).toBe('verification.edit_warning_optional');
  });

  it('warns with the optional copy when an optional verified field changes', () => {
    const { container } = renderField('root_email', 'new@x.in');
    expect(container.querySelector('output')?.textContent).toBe('verification.edit_warning_optional');
  });

  it('treats a reordered list or object as unchanged', () => {
    const list = renderField('root_skills', ['a', 'b']);
    expect(list.container.querySelector('output')).toBeNull();
    list.unmount();
    const obj = renderField('root_address', { pin: '411001', city: 'pune' });
    expect(obj.container.querySelector('output')).toBeNull();
  });

  it('ignores a field that was never verified and ids outside the root', () => {
    const fresh = renderField('root_trade', 'Welding');
    expect(fresh.container.querySelector('output')).toBeNull();
    expect(screen.queryByText('verification.status_verified')).toBeNull();
    fresh.unmount();
    const nested = renderField('address_city', 'Mumbai');
    expect(nested.container.querySelector('output')).toBeNull();
  });

  it('says a ticked detail the participant changed is waiting for the coordinator', () => {
    const ctx = { verification: { requiredFields: ['phone'], verifiedValues: {}, pendingRecheck: ['phone'] } };
    renderField('root_phone', '+919900122334', ctx);
    expect(screen.getByText('verification.recheck_note')).toBeTruthy();
    expect(screen.getByLabelText('root_phone')).toHaveAccessibleDescription('verification.recheck_note');
    expect(screen.queryByText('verification.status_verified')).toBeNull();
    renderField('root_email', 'g@x.in', ctx);
    expect(screen.getAllByText('verification.recheck_note')).toHaveLength(1);
  });
});
