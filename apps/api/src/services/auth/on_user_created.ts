import { sendWelcomeNotifications } from '@/notifications/welcome';
import { resolveSignupDomain } from '@/notifications/resolve_signup_domain';

/** Just enough of a freshly-created user to run the post-signup side effects. */
export interface CreatedUser {
  id: string;
  name: string;
  email?: string | null;
  phoneNumber?: string | null;
}

/**
 * Post-signup side effect for a new user: the welcome email/WhatsApp, with
 * copy chosen by the parked signup domain. Best-effort; it may not fail signup.
 *
 * Only tests call this; first-login provisioning (`provisioning.ts`) runs the
 * same step itself.
 */
export async function runAfterUserCreate(user: CreatedUser): Promise<void> {
  const signupDomain = await resolveSignupDomain({
    email: user.email ?? null,
    phoneNumber: user.phoneNumber ?? null,
  });

  await sendWelcomeNotifications(
    { userId: user.id, name: user.name, email: user.email ?? null, phoneNumber: user.phoneNumber ?? null },
    // No request context in a module-level hook, so failures go to the console.
    {
      error: (details, message) => console.error(message, details),
      warn: (details, message) => console.warn(message, details),
    },
    signupDomain,
  );
}
