import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import i18n from '@/i18n';
import type { DotActionSchema } from '@/engine/types';
import { ActionButton } from '../action-button';

const schema: DotActionSchema = {
  action_type: 'apply',
  from_domain: 'seeker',
  to_domain: 'provider',
  requirement_schema: { type: 'object', properties: {} },
};

describe('ActionButton label', () => {
  afterEach(async () => {
    await i18n.changeLanguage('en');
  });

  it('names the action in the current language', async () => {
    await i18n.changeLanguage('hi');
    render(<ActionButton actionType="apply" actionSchema={schema} onAction={vi.fn()} />);
    expect(screen.getByRole('button', { name: i18n.t('actions.type_apply') })).toBeInTheDocument();
    expect(screen.queryByText('Apply')).not.toBeInTheDocument();
  });
});
