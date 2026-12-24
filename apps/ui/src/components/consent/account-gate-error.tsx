import { useTranslation } from 'react-i18next';
import { DialogHeader, DialogTitle, DialogDescription } from '@/components/ui/dialog';
import { ResponsiveDialog } from '@/components/ui/responsive-dialog';
import { Button } from '@/components/ui/button';

export interface AccountGateErrorProps {
  onRetry: () => void;
  onSignOut: () => void;
  /** A retry is in flight. */
  busy?: boolean;
}

/**
 * The account steps could not be read or saved. Blocking, with Retry and
 * Sign out: the app is not used until the terms are recorded.
 */
export function AccountGateError({ onRetry, onSignOut, busy = false }: Readonly<AccountGateErrorProps>) {
  const { t } = useTranslation();
  const title = t('consent.gate_error_title', 'We could not save your agreement');
  return (
    <ResponsiveDialog
      open
      onOpenChange={() => {
        // Blocking: Retry or Sign out are the only ways on.
      }}
      dismissible={false}
      showCloseButton={false}
      title={title}
      contentClassName="max-w-md"
      onInteractOutside={(e) => e.preventDefault()}
      onEscapeKeyDown={(e) => e.preventDefault()}
    >
      <div role="alert" className="flex flex-col gap-4 p-6">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>
            {t(
              'consent.gate_error_desc',
              'Check your connection and try again. You can use the app once this is done.',
            )}
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-2 sm:flex-row-reverse">
          <Button type="button" onClick={onRetry} disabled={busy}>
            {t('common.retry', 'Try again')}
          </Button>
          <Button type="button" variant="outline" onClick={onSignOut}>
            {t('menu.sign_out', 'Sign out')}
          </Button>
        </div>
      </div>
    </ResponsiveDialog>
  );
}
