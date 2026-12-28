import { useAuthConfig } from '@/hooks/use-auth-config';

/**
 * True when the instance allows actions on other exchanges' records (copies).
 * Absent or false keeps copies read-only. The API refuses the action anyway
 * (`EXCHANGE_ACTIONS_DISABLED`); this only decides what the UI offers.
 */
export function useExchangeActionsEnabled(): boolean {
  const { config } = useAuthConfig();
  return config?.exchangeActionsEnabled === true;
}
