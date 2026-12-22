import z from 'zod';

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
});
export type U18StatusQuery = z.infer<typeof U18StatusQuerySchema>;

export type U18DobBody = z.infer<typeof U18DobBodySchema>;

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
