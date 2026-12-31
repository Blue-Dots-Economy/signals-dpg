import 'fastify';

declare module 'fastify' {
  interface FastifyRequest {
    user: {
      id: string;
      email: string;
      name: string;
      role?: string | null | undefined;
      [key: string]: any;
    };
    permissions?: Record<string, string[]>;
    /**
     * The aggregator / network-service org this request is acting on behalf of.
     * Populated by the acting_org preHandler (mounted on /api/v1/admin/*
     * and the aggregator-facing read paths). Absent on routes that don't
     * require the preHandler — handlers MUST treat this as optional.
     *
     * - `org_id`           — aggregator-dpg's `organisations.id` for an
     *                        aggregator, or the `organization` row's id for a
     *                        network service.
     * - `org_type`         — 'aggregator' | 'network_service'.
     *                        The preHandler accepts both; route handlers can
     *                        narrow further (e.g. aggregator dashboards require
     *                        'aggregator'). #518 retired a third type, `voice`,
     *                        which reached exactly as far as `network_service`;
     *                        the voice channel is identified by the token's
     *                        `azp`, not by its org type.
     * - `service_user_id`  — the user that owns the apikey that authenticated
     *                        the request (i.e. the integrating DPG's service
     *                        account in Signals).
     * - `old_org`          — set only when the call sent an aggregator's old
     *                        organisation id: that id, and the one coordinator
     *                        it stood for, which is all the call may reach.
     *                        `org_id` then holds the new id. Until #1270.
     */
    acting_org?: {
      org_id: string;
      org_type: 'aggregator' | 'network_service';
      service_user_id: string;
      old_org?: { id: string; coordinator_id: string };
    };
    /**
     * The acting-org grant carried by a verified Keycloak token — the set of
     * org ids this caller may assert via `x-acting-org-id` (§5.1 of the Keycloak
     * migration design). `['*']` means any.
     *
     * INTERNAL plumbing between the auth middleware and `acting_org.ts`; route
     * handlers should keep reading `request.acting_org`, whose shape is
     * unchanged. `undefined` means the token carried no grant at all — which
     * `ACTING_ORG_SOURCE=claim_preferred` treats as "fall back to the header"
     * and `claim_required` refuses.
     */
    acting_org_grant?: string[];
    /**
     * The Keycloak client id (`azp`) a service-account token was issued to —
     * e.g. `aggregator-dpg`, `voice-dpg`. Set only on the client-credentials
     * path; `undefined` for cookie sessions and apikey callers.
     *
     * This is the audit channel #518 left behind when it retired the `voice`
     * org type. Every service org is `network_service` now, so `acting_org`
     * identifies the TIER and this identifies the SERVICE. Use it for audit,
     * support triage and logging — never for authorization, which is the
     * distinction the retired type got wrong.
     */
    service_client_id?: string;
    /**
     * The coordinator behind a forwarded user token (#1054,
     * `KEYCLOAK_FORWARDED_CLIENTS`). The request runs as the paired service
     * account (`request.user`, `service_client_id`); `roles` feed the OPA
     * permission check in `auth_middleware` (#1052), the rest is for audit and
     * logs only. Its presence makes `acting_org`
     * take the org from the token grant in every `ACTING_ORG_SOURCE` mode,
     * and keeps the caller out of service-only allowlists.
     */
    forwarded_user?: {
      /** Keycloak subject of the coordinator. */
      sub: string;
      /** The token's `user_id` claim, or the owner's own coordinator account the call names (#1307). */
      user_id: string | undefined;
      /** The user client the token was issued to, e.g. `aggregator-portal`. */
      azp: string;
      /** That account's roles; the token's plain roles when there is no account. */
      roles: string[];
    };
    /**
     * The owner account of the `x-api-key` the auth middleware verified. Set
     * only on that path, so its presence means the key was checked, unlike the
     * header itself.
     */
    api_key_user_id?: string;
    /**
     * Set when the verified service principal is in `VOICE_CLIENT_IDS` and
     * `VOICE_FENCE_MODE` is not `off` (#1050). Set only by
     * `services/authz/voice_fence.ts`, from the verified credential.
     */
    voice_caller?: { principal: string };
    /**
     * Set when a cookie session is bound to a child identity row: the request
     * runs as the guardian account (`request.user`) and sees only that child's
     * profiles. Set only by `resolve_browser_session.ts`, from the session's
     * stored `identityId`; `auth_middleware` clears it before resolving.
     */
    subject_scope?: { identity_id: string };
    /**
     * Set by `scoped_write_gate` when a child session's request carried a
     * valid guardian OTP. The action gate takes it as the guardian's answer.
     */
    guardian_approved?: true;
    /**
     * Set when a cookie session's sign-in has several identity rows and none
     * is chosen yet. `request.user` is not set, and only routes marked
     * `identity_choice_allowed` answer.
     */
    identity_choice_pending?: true;
    /**
     * The verified token `sub` of a cookie session. Set only by
     * `resolve_browser_session.ts`, so its presence also marks the cookie
     * channel; the identity chooser lists and checks rows against it.
     */
    session_subject?: string;
  }
}
