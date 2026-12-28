import { describe, it, expect, vi } from 'vitest';
import { renderHook } from '@testing-library/react';

const authConfig = vi.hoisted(() => ({ value: undefined as { exchangeActionsEnabled?: boolean } | undefined }));
vi.mock('@/hooks/use-auth-config', () => ({
  useAuthConfig: () => ({ config: authConfig.value, isLoading: false, isKeycloakLogin: true }),
}));

import { useExchangeActionsEnabled } from '@/hooks/use-exchange-actions-enabled';

describe('useExchangeActionsEnabled', () => {
  it.each([
    [undefined, false],
    [{}, false],
    [{ exchangeActionsEnabled: false }, false],
    [{ exchangeActionsEnabled: true }, true],
  ])('reads %j as %s', (config, expected) => {
    authConfig.value = config;
    expect(renderHook(() => useExchangeActionsEnabled()).result.current).toBe(expected);
  });
});
