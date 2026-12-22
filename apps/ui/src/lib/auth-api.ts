import { createApiClient } from './api-client';
import { setCsrfToken } from './bff-session';
import { DEFAULT_DIAL_CODE, isMobilePhone, storedPhone } from '@/components/auth/phone-input';

const apiClient = createApiClient();

export interface AuthIdentifier {
  email?: string;
  phoneNumber?: string;
}

export interface CheckUserResponse {
  userExists: boolean;
}

export interface RequestOtpResponse {
  ok: boolean;
  user: boolean;
}

export interface User {
  id: string;
  name: string;
  email: string | null;
  emailVerified: boolean;
  phoneNumber: string | null;
  phoneNumberVerified: boolean;
  image: string;
  role: string;
  banned: boolean;
  banReason: string | null;
  banExpires: string | null;
  createdAt: string;
  updatedAt: string;
  /** First browser session in the app (from `/auth/me`); plays the welcome
   * tours. Absent when not known. */
  firstLogin?: boolean;  /**
   * Several people use this sign-in and none is chosen yet (#1111): the app
   * shows "Who is using the app?" before anything else.
   */
  identityChoiceRequired?: boolean;
  /** Set when a child is signed in as themselves on the guardian's account. */
  sessionScope?: SessionScope | null;
}

export interface VerifyOtpResponse {
  redirect: boolean;
  token: string;
  user: User;
}

export interface SessionResponse {
  user: User | null;
  token: string | null;
  session: {
    id: string;
    expiresAt: string;
  } | null;
}

export function normalizePhoneNumber(phoneNumber: string): string {
  const stored = storedPhone(phoneNumber); // the API's form, e.g. without a trunk 0
  if (stored) return stored;
  // Strip whitespace, dashes and parens first so "+91 9876543210" and
  // "+919876543210" normalize to one canonical shape (no duplicate rows).
  const cleaned = phoneNumber.replace(/[\s\-()]/g, '');
  const digits = cleaned.replace(/\D/g, '');
  if (cleaned.startsWith('+')) return `+${digits}`;
  if (digits.length === 10) return `${DEFAULT_DIAL_CODE}${digits}`;
  return `+${digits}`;
}

/** A mobile in one of the deployment's countries; a number without `+` is read in the first. */
export function isValidPhoneNumber(phoneNumber: string): boolean {
  return isMobilePhone(phoneNumber.trim());
}

/**
 * Identifier params for the pre-login consent status check. The phone must be
 * normalized like the stored value (`normalizePhoneNumber`), or the
 * exact-match lookup in `/consent/status-by-identifier` misses a returning user
 * and the gate re-prompts every login.
 */
export function consentStatusIdentifier(
  identifier: AuthIdentifier,
): { phone?: string; email?: string } {
  const param: { phone?: string; email?: string } = {};
  if (identifier.email) param.email = identifier.email;
  if (identifier.phoneNumber) param.phone = normalizePhoneNumber(identifier.phoneNumber);
  return param;
}

function normalizeIdentifier(identifier: AuthIdentifier): AuthIdentifier {
  const email = identifier.email?.trim().toLowerCase();
  const phoneNumber = identifier.phoneNumber?.trim();

  return {
    ...(email ? { email } : {}),
    ...(phoneNumber ? { phoneNumber: normalizePhoneNumber(phoneNumber) } : {}),
  };
}

export async function checkUser(identifier: AuthIdentifier): Promise<CheckUserResponse> {
  const response = await apiClient.post<CheckUserResponse>('/api/auth/unified-otp/check-user', {
    ...normalizeIdentifier(identifier),
  });
  return response.data;
}

export interface U18PrecheckResponse {
  /** Existing user on a guardian-gated domain with no stored DOB. */
  requiresDob: boolean;
}

/**
 * Public pre-OTP check: does this existing user still need to give their age
 * (they hold a gated-domain profile and `user.age` is unset)? Decides whether
 * the login flow shows the birth-year and guardian steps before the user's OTP.
 */
export async function u18Precheck(
  network: string,
  identifier: AuthIdentifier,
): Promise<U18PrecheckResponse> {
  const response = await apiClient.post<U18PrecheckResponse>('/api/v1/auth/u18-precheck', {
    network,
    ...normalizeIdentifier(identifier),
  });
  return response.data;
}

export async function requestOtp(identifier: AuthIdentifier): Promise<RequestOtpResponse> {
  const response = await apiClient.post<RequestOtpResponse>('/api/auth/unified-otp/request', {
    ...normalizeIdentifier(identifier),
  });
  return response.data;
}

export async function verifyOtp(
  identifier: AuthIdentifier,
  otp: string,
  name?: string
): Promise<VerifyOtpResponse> {
  const response = await apiClient.post<VerifyOtpResponse>('/api/auth/unified-otp/verify', {
    ...normalizeIdentifier(identifier),
    otp,
    name: name || 'user',
  });
  return response.data;
}

export async function signOut(): Promise<void> {
  await apiClient.post('/api/auth/sign-out');
}

export async function getSession(): Promise<SessionResponse> {
  const response = await apiClient.get<SessionResponse>('/api/auth/get-session');
  return response.data;
}

/** `GET /api/v1/auth/me`: the local `user` mirror's view. */
export interface MeResponse {
  id: string;
  email: string;
  name: string;
  role: string | null;
  /** True only in the person's first browser session in the app. */
  first_login: boolean;
  /**
   * The sign-in has several people on it (a shared phone or email) and none is
   * chosen yet: every other route answers 409 until one is.
   */
  identity_choice_required?: boolean;
  /** A child's own session on the guardian's account; `null` for the account holder. */
  session_scope?: SessionScope | null;
}

/** A child signed in as themselves (#1111). `label` is the child's name. */
export interface SessionScope {
  kind: 'child';
  identity_id: string;
  label: string;
}

/**
 * "Who am I" after the Keycloak redirect. The request also provisions the local
 * user mirror on a first login, which is when a new Keycloak subject becomes a
 * signals user.
 */
export async function fetchMe(): Promise<MeResponse> {
  const response = await apiClient.get<MeResponse>('/api/v1/auth/me');
  return response.data;
}

export type LoginChannel = 'email' | 'phone';

/** OIDC details the API advertises. Null when Keycloak isn't configured. */
export interface KeycloakPublicConfig {
  url: string;
  realm: string;
  clientId: string;
}

export interface AuthConfigResponse {
  selfSignupAllowed: boolean;
  loginChannels: LoginChannel[];
  /**
   * The instance's identity provider, read at runtime to pick the login screen
   * (see lib/keycloak-config.ts). The API always sends `keycloak`; an absent
   * value is treated as `betterauth`, the legacy OTP screen.
   */
  authProvider?: 'betterauth' | 'keycloak';
  keycloak?: KeycloakPublicConfig | null;
  /** False: a minor sends or accepts one request at a time (#917). Absent on older APIs. */
  minorBulkActionsEnabled?: boolean;
  /**
   * MINOR_SESSIONS_ENABLED (#1111): whether someone aged 18 or under can sign
   * up on a parent or guardian's account. Absent on older APIs, read as off.
   */
  minor_sessions_enabled?: boolean;
}

export interface SignupResponse {
  ok: true;
  /** The identifier already belongs to someone — send them to sign in. */
  alreadyRegistered: boolean;
}

/**
 * Self-signup: creates the Keycloak identity only. The local signals user
 * appears at the first successful login, once the person has proved they own
 * the identifier via OTP. Needed because the OTP authenticator SPI cannot
 * create users and Keycloak's own registration form is password-based.
 */
export async function signupWithKeycloak(
  body: { name: string; domain?: string; age?: number } & AuthIdentifier
): Promise<SignupResponse> {
  const response = await apiClient.post<SignupResponse>('/api/v1/auth/signup', {
    name: body.name,
    ...normalizeIdentifier(body),
    ...(body.domain ? { domain: body.domain } : {}),
    ...(body.age !== undefined ? { age: body.age } : {}),
  });
  return response.data;
}

export async function fetchAuthConfig(): Promise<AuthConfigResponse> {
  const response = await apiClient.get<AuthConfigResponse>('/api/v1/auth/config');
  return response.data;
}

/** The child's own phone or email, or the guardian's when they share one. */
function minorContact(identifier: AuthIdentifier): { phone: string } | { email: string } {
  const { email, phoneNumber } = normalizeIdentifier(identifier);
  if (phoneNumber) return { phone: phoneNumber };
  return { email: email ?? '' };
}

export interface StartMinorSignupInput {
  minor: AuthIdentifier;
  minorName: string;
  minorBirthYear: number;
  guardian: AuthIdentifier;
  network: string;
  domain: string;
}

/**
 * Starts a sign-up for someone aged 18 or under. Nothing is created yet: the
 * API sends the guardian a code (also on a shared contact) and keeps the
 * sign-up in an httpOnly cookie for the next step.
 */
export async function startMinorSignup(
  input: StartMinorSignupInput,
): Promise<{ shared: boolean; guardianSentTo: string }> {
  const response = await apiClient.post<{ shared: boolean; guardian_sent_to: string }>(
    '/api/v1/auth/minor-signup',
    {
      minor: minorContact(input.minor),
      minor_name: input.minorName.trim(),
      minor_birth_year: input.minorBirthYear,
      guardian: minorContact(input.guardian),
      network: input.network,
      domain: input.domain,
    },
  );
  return { shared: response.data.shared, guardianSentTo: response.data.guardian_sent_to };
}

/**
 * The guardian's step. The code is needed until the API has accepted it once,
 * so a follow-up that only adds `adultConfirmed` sends no code.
 */
export async function confirmMinorSignupGuardian(input: {
  otp?: string;
  adultConfirmed?: boolean;
}): Promise<{ loginHint: string }> {
  const response = await apiClient.post<{ next: 'login'; login_hint: string }>(
    '/api/v1/auth/minor-signup/guardian',
    {
      ...(input.otp ? { otp: input.otp } : {}),
      ...(input.adultConfirmed ? { adult_confirmed: true } : {}),
    },
  );
  return { loginHint: response.data.login_hint };
}

/** One person who can use this sign-in: the account holder or a child. */
export interface SignInIdentity {
  identity_id: string;
  kind: 'guardian' | 'child';
  /** A name to show; never a phone or email. */
  label: string;
}

export async function listSignInIdentities(): Promise<SignInIdentity[]> {
  const response = await apiClient.get<{ identities: SignInIdentity[] }>('/api/v1/auth/identities');
  return response.data.identities;
}

/**
 * Binds the browser session to one person. The API rotates the session, so the
 * old CSRF token stops working and the returned one replaces it.
 */
export async function selectSignInIdentity(identityId: string): Promise<void> {
  const response = await apiClient.post<{ identity_id: string; csrf_token: string }>(
    '/api/v1/auth/identities/select',
    { identity_id: identityId },
  );
  setCsrfToken(response.data.csrf_token);
}
