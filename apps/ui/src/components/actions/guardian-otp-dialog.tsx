import * as React from 'react';
import { useTranslation } from 'react-i18next';
import { Loader2, OctagonX } from 'lucide-react';
import { useIsMobile } from '@/hooks/use-mobile';
import { Alert, AlertTitle, AlertDescription } from '@/components/ui/alert';
import { OtpInput } from '@/components/auth/otp-input';
import { guardianOtpErrorFromThrown, type GuardianOtpErrorCode } from '@/lib/action-api';
import { apiErrorMessage } from '@/lib/api-error';
import { GuardianOtpPurpose, type GuardianPurpose } from '@/components/consent/u18/guardian-otp-purpose';

import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';

import { Drawer, DrawerContent, DrawerHeader, DrawerTitle } from '@/components/ui/drawer';

export interface GuardianOtpDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /**
   * Called with the ward's 6-digit code; should resubmit the same action with
   * `guardianOtp` and resolve on success. The caller closes the dialog; this
   * component never closes itself. On failure throw the original error,
   * which `guardianOtpErrorFromThrown` maps to an inline message.
   */
  onSubmitOtp: (otp: string) => Promise<void>;
  /** Shows a "Not you? Log out" link so a stuck ward can sign out. */
  onLogout?: () => void;
  /** What this OTP authorises, shown in the "Guardian approval for" panel. */
  purpose?: GuardianPurpose;
  /** Masked guardian contact the code went to (`******7347`), from the API's `sent_to`. */
  sentTo?: string;
  /** Replaces the guardian-facing heading, for a dialog the child reads. */
  title?: string;
  /** Replaces the "we sent a code" line. */
  description?: string;
}

interface InlineErrorState {
  code: GuardianOtpErrorCode | null;
  title: string;
  description: string;
}

function messageForCode(
  code: GuardianOtpErrorCode | null,
  t: (key: string, defaultValue: string) => string,
): { title: string; description: string } {
  switch (code) {
    case 'GUARDIAN_OTP_INVALID':
      return {
        title: t('actions.guardian_otp_error_invalid_title', 'Incorrect code'),
        description: t(
          'actions.guardian_otp_error_invalid_desc',
          'That code is invalid or expired. Please try again.',
        ),
      };
    case 'GUARDIAN_OTP_THROTTLED':
    case 'GUARDIAN_OTP_RATE_LIMITED':
      return {
        title: t('actions.guardian_otp_error_throttled_title', 'Too many attempts'),
        description: t(
          'actions.guardian_otp_error_throttled_desc',
          'Please wait a bit before trying again.',
        ),
      };
    case 'OTP_PROVIDER_UNAVAILABLE':
      return {
        title: t('actions.guardian_otp_error_unavailable_title', "Confirmation isn't available"),
        description: t(
          'actions.guardian_otp_error_unavailable_desc',
          "Guardian confirmation isn't available on this instance.",
        ),
      };
    default:
      return {
        title: t('actions.guardian_otp_error_generic_title', "Couldn't confirm the code"),
        description: t(
          'actions.guardian_otp_error_generic_desc',
          'Something went wrong confirming the code. Please try again.',
        ),
      };
  }
}

export function GuardianOtpDialog({ open, onOpenChange, onSubmitOtp, onLogout, purpose, sentTo, title: titleOverride, description: descriptionOverride }: Readonly<GuardianOtpDialogProps>) {
  const { t } = useTranslation();
  const isMobile = useIsMobile();
  const [isSubmitting, setIsSubmitting] = React.useState(false);
  const [otpKey, setOtpKey] = React.useState(0);
  const [inlineError, setInlineError] = React.useState<InlineErrorState | null>(null);

  React.useEffect(() => {
    if (!open) return;
    setInlineError(null);
    setIsSubmitting(false);
    setOtpKey((k) => k + 1);
  }, [open]);

  const handleOtpComplete = async (otp: string) => {
    setIsSubmitting(true);
    setInlineError(null);
    try {
      await onSubmitOtp(otp);
    } catch (err) {
      const code = guardianOtpErrorFromThrown(err);
      const { title, description } = messageForCode(code, t);
      // An unclassified failure (network, server, other 4xx) says what actually happened.
      setInlineError({ code, title, description: code ? description : apiErrorMessage(err, t, description) });
      setOtpKey((k) => k + 1);
    } finally {
      setIsSubmitting(false);
    }
  };

  const title = titleOverride ?? t(
    'actions.guardian_otp_title',
    'Enter the code to confirm for your child',
  );
  const description = descriptionOverride ?? (sentTo
    ? t('actions.guardian_otp_desc_sent_to', {
        sentTo,
        defaultValue: 'We sent a code to {{sentTo}}. Enter it below.',
      })
    : t(
        'actions.guardian_otp_desc',
        'We sent a code to your phone or email. Enter it below.',
      ));

  const body = (
    <div className="flex flex-col gap-4">
      {purpose && <GuardianOtpPurpose purpose={purpose} />}
      <p className="text-sm text-muted-foreground">{description}</p>

      <div className="flex justify-center">
        <OtpInput key={otpKey} onComplete={(otp) => void handleOtpComplete(otp)} disabled={isSubmitting} />
      </div>

      {isSubmitting && (
        <div className="flex justify-center">
          <Loader2 className="h-5 w-5 animate-spin text-primary" />
        </div>
      )}

      {inlineError && (
        <Alert variant="destructive">
          <OctagonX className="h-4 w-4" />
          <AlertTitle>{inlineError.title}</AlertTitle>
          <AlertDescription>{inlineError.description}</AlertDescription>
        </Alert>
      )}

      {onLogout && (
        <div className="text-center">
          <button
            type="button"
            onClick={onLogout}
            className="text-sm text-muted-foreground underline underline-offset-4 hover:text-foreground"
          >
            {t('u18.logout', 'Not you? Log out')}
          </button>
        </div>
      )}
    </div>
  );

  if (isMobile) {
    return (
      <Drawer open={open} onOpenChange={onOpenChange}>
        <DrawerContent className="max-h-[90dvh] overflow-hidden p-0">
          <DrawerHeader className="text-left">
            <DrawerTitle>{title}</DrawerTitle>
          </DrawerHeader>
          <div className="px-6 pb-6">{body}</div>
        </DrawerContent>
      </Drawer>
    );
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[440px] max-h-[90dvh] overflow-y-auto gap-4 p-6">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
        </DialogHeader>
        {body}
      </DialogContent>
    </Dialog>
  );
}
