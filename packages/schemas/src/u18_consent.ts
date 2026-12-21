import z from 'zod';
import { normalizeE164Phone } from './phone';

/**
 * A guardian phone, normalised to E.164 at capture (R14), so what is stored,
 * hashed and sent is always the canonical form. A value that cannot be made
 * E.164 is a 400.
 */
const GuardianPhoneSchema = z.string().min(1).transform((value, ctx) => {
  const phone = normalizeE164Phone(value);
  if (!phone) {
    ctx.addIssue({ code: 'custom', message: 'Enter a valid phone number, e.g. +919876543210' });
    return z.NEVER;
  }
  return phone;
});

/** A guardian email, trimmed and validated at capture (R14). */
const GuardianEmailSchema = z.string().trim().email();

export const U18DobBodySchema = z.object({
  network: z.string().min(1),
  // Age in years, derived from the birth year on the client and stored on
  // user.age. Minor means age <= 18, since no birth month is collected.
  age: z.coerce.number().int().min(0).max(120),
});
export const U18DobResponseSchema = z.object({ isMinor: z.boolean() });

// Read-only U18 status for the authenticated ward, derived from the stored
// `user.age`, so the UI can decide on the guardian flow without re-asking.
export const U18StatusQuerySchema = z.object({ network: z.string().min(1) });
export const U18StatusResponseSchema = z.object({
  /** An age is already stored for this user (never ask again). */
  hasBirthData: z.boolean(),
  /** Derived from the stored age; false when no age captured yet. */
  isMinor: z.boolean(),
  /** A guardian has already been OTP-verified for this user. */
  guardianVerified: z.boolean(),
  /** How the guardian gets OTPs; null before a guardian is on file. */
  guardianContactType: z.enum(['phone', 'email']).nullable(),
});
export type U18StatusQuery = z.infer<typeof U18StatusQuerySchema>;

export const U18GuardianBodySchema = z
  .object({
    network: z.string().min(1),
    brand: z.string().min(1).nullish(),
    guardianName: z.string().min(1),
    // Both contacts the guardian supplied — at least one required. The server
    // resolves the OTP channel (phone preferred) and stores whatever is given.
    guardianEmail: GuardianEmailSchema.optional(),
    guardianPhone: GuardianPhoneSchema.optional(),
    // Ward's guardian-validity attestation (D12) — must be explicitly true.
    guardianDeclarationAccepted: z.literal(true),
    // Ack when a guardian contact matches the ward's own (warn-and-confirm,
    // not a hard reject).
    sameContactAcknowledged: z.boolean().optional(),
  })
  .refine((v) => Boolean(v.guardianEmail) || Boolean(v.guardianPhone), {
    message: 'Provide at least one guardian contact (email or phone)',
    path: ['guardianPhone'],
  });
export const U18GuardianResponseSchema = z.object({ otpSent: z.boolean() });

export const U18GuardianVerifyBodySchema = z.object({
  network: z.string().min(1),
  brand: z.string().min(1).nullish(),
  otp: z.string().length(6),
});
export const U18GuardianVerifyResponseSchema = z.object({ verified: z.boolean() });

export type U18DobBody = z.infer<typeof U18DobBodySchema>;
export type U18GuardianBody = z.infer<typeof U18GuardianBodySchema>;
export type U18GuardianVerifyBody = z.infer<typeof U18GuardianVerifyBodySchema>;

export const U18ProfileConsentBodySchema = z.object({
  network: z.string().min(1),
  brand: z.string().min(1).nullish(),
  item_domain: z.string().min(1),
  item_type: z.string().min(1),
  item_id: z.string().uuid(),
});
export const U18ProfileConsentResponseSchema = z.object({ otpSent: z.boolean(), sent_to: z.string().optional() });

export const U18ProfileConsentVerifyBodySchema = U18ProfileConsentBodySchema.extend({
  otp: z.string().length(6),
});
export const U18ProfileConsentVerifyResponseSchema = z.object({
  verified: z.boolean(),
  promoted: z.boolean(),
  // Present only when the live profile limit kept the profile in draft.
  message: z.string().optional(),
});

export type U18ProfileConsentBody = z.infer<typeof U18ProfileConsentBodySchema>;
export type U18ProfileConsentVerifyBody = z.infer<typeof U18ProfileConsentVerifyBodySchema>;

// Pre-create guardian consent: the guardian (an adult owner) verifies an OTP
// before the minor's profile exists. Verify sets a short-lived server token
// that `finalize` consumes after creation. `subject_birth_year` is the minor's,
// the same value later sent to `POST /items`.
export const U18ProfilePrecreateBodySchema = z.object({
  network: z.string().min(1),
  brand: z.string().min(1).nullish(),
  item_domain: z.string().min(1),
  subject_birth_year: z.number().int().min(1900).max(2100),
});
export const U18ProfilePrecreateResponseSchema = z.object({ otpSent: z.boolean(), sent_to: z.string().optional() });

export const U18ProfilePrecreateVerifyBodySchema = U18ProfilePrecreateBodySchema.extend({
  otp: z.string().length(6),
});
export const U18ProfilePrecreateVerifyResponseSchema = z.object({ verified: z.boolean() });

// Called right after the item is created: consumes the pre-create token,
// writes the guardian profile_creation row and promotes the item to live.
export const U18ProfileFinalizeBodySchema = U18ProfileConsentBodySchema;
export const U18ProfileFinalizeResponseSchema = z.object({
  promoted: z.boolean(),
  // Present only when the live profile limit kept the profile in draft.
  message: z.string().optional(),
});

export type U18ProfilePrecreateBody = z.infer<typeof U18ProfilePrecreateBodySchema>;
export type U18ProfilePrecreateVerifyBody = z.infer<typeof U18ProfilePrecreateVerifyBodySchema>;
export type U18ProfileFinalizeBody = z.infer<typeof U18ProfileFinalizeBodySchema>;

// Pre-auth guardian consent during signup: there is no account yet, so these
// bodies carry exactly one signup identifier (email or phoneNumber).

const EXACTLY_ONE_IDENTIFIER = {
  message: 'Exactly one of email or phoneNumber is required',
  path: ['email'],
};

export const SignupGuardianBodySchema = z
  .object({
    network: z.string().min(1),
    domain: z.string().min(1),
    email: z.string().email().optional(),
    phoneNumber: z.string().min(1).optional(),
    // Age in years, derived from the birth year on the client.
    age: z.coerce.number().int().min(0).max(120),
    guardianName: z.string().min(1),
    // Both guardian contacts — at least one required; server resolves the OTP
    // channel (phone preferred) and stores whatever is given.
    guardianEmail: GuardianEmailSchema.optional(),
    guardianPhone: GuardianPhoneSchema.optional(),
    // Ward's guardian-validity attestation (D12) — must be explicitly true.
    guardianDeclarationAccepted: z.literal(true),
    // Ack when a guardian contact matches the signup identifier (warn-and-confirm,
    // not a hard reject).
    sameContactAcknowledged: z.boolean().optional(),
  })
  .refine((v) => Boolean(v.email) !== Boolean(v.phoneNumber), EXACTLY_ONE_IDENTIFIER)
  .refine((v) => Boolean(v.guardianEmail) || Boolean(v.guardianPhone), {
    message: 'Provide at least one guardian contact (email or phone)',
    path: ['guardianPhone'],
  });
export const SignupGuardianResponseSchema = z.object({ otpSent: z.boolean() });

export const SignupGuardianVerifyBodySchema = z
  .object({
    network: z.string().min(1).optional(),
    email: z.string().email().optional(),
    phoneNumber: z.string().min(1).optional(),
    otp: z.string().length(6),
  })
  .refine((v) => Boolean(v.email) !== Boolean(v.phoneNumber), EXACTLY_ONE_IDENTIFIER);
export const SignupGuardianVerifyResponseSchema = z.object({ verified: z.boolean() });

export type SignupGuardianBody = z.infer<typeof SignupGuardianBodySchema>;
export type SignupGuardianVerifyBody = z.infer<typeof SignupGuardianVerifyBodySchema>;
