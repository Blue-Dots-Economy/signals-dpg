/**
 * Keycloak identity creation for admin-onboarded participants.
 *
 * `POST /api/v1/admin/participant` writes the local `user` row
 * (`insertLocalUser`), but login goes through the realm's OTP flow, which
 * fails with `user_not_found` when no realm user owns the identifier, and
 * `selfSignup` would answer `alreadyRegistered` for the local row. So the
 * realm identity is created here with the id signals chose, via
 * `partialImport`, keeping `keycloak user.id == sub == signals user.id`
 * (`items.created_by` and every `*_owner` column key on it).
 *
 * Fails closed: a participant with no realm identity cannot log in, so a
 * failure is returned to the caller, not logged and swallowed.
 */

import type { FastifyBaseLogger } from 'fastify';
import { authConfig, keycloakConfig } from '@/config';
import { KeycloakAdminClient } from '@/services/auth/keycloak_admin';
import { mapUserToKeycloak } from '@/services/auth/user_to_keycloak';

/** Why a participant's realm identity could not be created. */
export type ParticipantIdentityErrorCode =
  /** The Keycloak admin client is not configured. */
  | 'IDENTITY_PROVIDER_NOT_CONFIGURED'
  /** The row carries neither an email nor a phone, so it has no username. */
  | 'NO_IDENTIFIER'
  /** Another realm user already owns these identifiers. */
  | 'IDENTITY_CONFLICT'
  /** Keycloak rejected the import, or the id did not survive it. */
  | 'IDENTITY_CREATE_FAILED';

export type ParticipantIdentityResult =
  | {
      ok: true;
      /** False when the realm identity already existed. Callers use this only for logging. */
      created: boolean;
    }
  | { ok: false; code: ParticipantIdentityErrorCode; message: string };

/** Everything needed to mint the realm identity for an onboarded participant. */
export interface ParticipantIdentityInput {
  /** The signals `user.id`. Becomes the Keycloak `sub`, unchanged. */
  userId: string;
  name: string;
  email: string | null;
  /** E.164, already normalised by the route. Drives the phone OTP channel. */
  phoneNumber: string | null;
  /** Extra realm-user attributes, written with the user. */
  attributes?: Record<string, string[]>;
  log: FastifyBaseLogger;
}

let adminClient: KeycloakAdminClient | null = null;

/** Test seam: forget the memoised admin client. */
export function resetParticipantIdentityState(): void {
  adminClient = null;
}

function getAdminClient(): KeycloakAdminClient | null {
  if (adminClient) return adminClient;
  if (!keycloakConfig.internal_base_url || !keycloakConfig.api_client_secret) {
    return null;
  }
  adminClient = new KeycloakAdminClient({
    baseUrl: keycloakConfig.internal_base_url,
    realm: keycloakConfig.realm,
    clientId: keycloakConfig.api_client_id,
    clientSecret: keycloakConfig.api_client_secret,
  });
  return adminClient;
}

/**
 * The realm-user attribute set on a child's realm user made by the minor sign-up.
 * Provisioning never turns a marked user into an ordinary account: it survives
 * the sign-up's Redis keys expiring.
 */
export const MINOR_SIGNUP_ATTRIBUTE = 'signals_minor_signup';

export type MinorSignupMark = 'marked' | 'unmarked' | 'absent' | 'unconfigured';

/** Whether a realm user carries the minor sign-up mark. Throws when Keycloak cannot be read. */
export async function readMinorSignupMark(id: string): Promise<MinorSignupMark> {
  const client = getAdminClient();
  if (!client) return 'unconfigured';
  const user = await client.getUserById(id);
  if (!user) return 'absent';
  return user.attributes?.[MINOR_SIGNUP_ATTRIBUTE]?.includes('true') ? 'marked' : 'unmarked';
}

/**
 * Sets or clears the mark. Setting reads the user back, since a realm whose
 * user profile does not keep the attribute accepts the write and drops it.
 * Throws when the admin client is missing or the mark did not stick.
 */
export async function setMinorSignupMark(id: string, on: boolean): Promise<void> {
  const client = getAdminClient();
  if (!client) throw new Error('Keycloak admin client is not configured');
  await client.setUserAttribute(id, MINOR_SIGNUP_ATTRIBUTE, on ? ['true'] : []);
  if (!on) return;
  if ((await readMinorSignupMark(id)) !== 'marked') {
    throw new Error(`the realm did not keep the ${MINOR_SIGNUP_ATTRIBUTE} attribute`);
  }
}

/** Deletes a realm user; a missing one is not an error. Throws when the admin client is missing. */
export async function deleteRealmUser(id: string): Promise<void> {
  const client = getAdminClient();
  if (!client) throw new Error('Keycloak admin client is not configured');
  await client.deleteUser(id);
}

/**
 * The ids of the realm users holding this email or phone, or null when the
 * admin client is not configured. Several ids mean the identifiers are split
 * across users.
 */
export async function findRealmUserIds(input: {
  email: string | null;
  phoneNumber: string | null;
}): Promise<string[] | null> {
  const client = getAdminClient();
  if (!client) return null;
  const [byEmail, byPhone] = await Promise.all([
    input.email ? client.findByEmail(input.email) : [],
    input.phoneNumber ? client.findByPhone(input.phoneNumber) : [],
  ]);
  return [...new Set([...byEmail, ...byPhone].map((user) => user.id))];
}

/**
 * Creates the Keycloak identity for an already-written signals `user` row.
 *
 * Idempotent: an identity already carrying `userId` is reported as success
 * (`created: false`), so a retried onboard does not fail on its own previous
 * work. Any other failure is a typed result the caller must surface.
 */
export async function createParticipantKeycloakIdentity(
  input: ParticipantIdentityInput,
): Promise<ParticipantIdentityResult> {
  if (!authConfig.keycloak_enabled) return { ok: true, created: false };

  const client = getAdminClient();
  if (!client) {
    input.log.error(
      { user_id: input.userId },
      'participant identity: KEYCLOAK_API_CLIENT_SECRET is not configured, so the ' +
        'realm identity cannot be created and the participant could never log in',
    );
    return {
      ok: false,
      code: 'IDENTITY_PROVIDER_NOT_CONFIGURED',
      message: 'Keycloak is not configured for user administration on this instance',
    };
  }

  const mapped = mapUserToKeycloak({
    id: input.userId,
    name: input.name,
    email: input.email,
    // Onboarding by an aggregator proves nothing about the identifier; the OTP
    // login verifies it.
    emailVerified: false,
    phoneNumber: input.phoneNumber,
    phoneNumberVerified: false,
    role: 'user',
    banned: false,
    banReason: null,
    banExpires: null,
  });

  if (!mapped.ok) {
    input.log.warn(
      { user_id: input.userId, reason: mapped.message },
      'participant identity: could not map the user for Keycloak',
    );
    return { ok: false, code: 'NO_IDENTIFIER', message: mapped.message };
  }

  const start = Date.now();
  try {
    const user = input.attributes
      ? { ...mapped.user, attributes: { ...mapped.user.attributes, ...input.attributes } }
      : mapped.user;
    const outcome = await client.createUserPreservingId(user);

    switch (outcome.kind) {
      case 'created':
        input.log.info({
          operation: 'createParticipantKeycloakIdentity',
          status: 'success',
          latency_ms: Date.now() - start,
          user_id: input.userId,
        });
        return { ok: true, created: true };

      case 'already_exists':
        // A retry, or the migration script got here first. The id matches.
        input.log.info({
          operation: 'createParticipantKeycloakIdentity',
          status: 'skipped',
          latency_ms: Date.now() - start,
          user_id: input.userId,
        });
        return { ok: true, created: false };

      case 'created_with_different_id':
        // Not expected on the partialImport path; reported because it breaks
        // `sub == user.id`.
        input.log.error({
          operation: 'createParticipantKeycloakIdentity',
          status: 'failure',
          latency_ms: Date.now() - start,
          user_id: input.userId,
          error: `Keycloak assigned id ${outcome.assignedId}`,
          error_type: 'IdPreservationFailed',
        });
        return {
          ok: false,
          code: 'IDENTITY_CREATE_FAILED',
          message: 'Keycloak did not preserve the user id',
        };

      case 'conflict': {
        input.log.error({
          operation: 'createParticipantKeycloakIdentity',
          status: 'failure',
          latency_ms: Date.now() - start,
          user_id: input.userId,
          error: outcome.detail,
          error_type: 'IdentityConflict',
        });
        return {
          ok: false,
          code: 'IDENTITY_CONFLICT',
          message: 'Another account already owns this email or phone number',
        };
      }
    }
  } catch (err) {
    input.log.error({
      operation: 'createParticipantKeycloakIdentity',
      status: 'failure',
      latency_ms: Date.now() - start,
      user_id: input.userId,
      error: err instanceof Error ? err.message : String(err),
      error_type: err instanceof Error ? err.constructor.name : 'Unknown',
    });
    return {
      ok: false,
      code: 'IDENTITY_CREATE_FAILED',
      message: 'Could not reach Keycloak to create the participant identity',
    };
  }
}
