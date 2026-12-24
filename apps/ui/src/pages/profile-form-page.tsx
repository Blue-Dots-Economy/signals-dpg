import * as React from 'react';
import { useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { useTranslation } from 'react-i18next';
import { OctagonX } from 'lucide-react';
import type { RJSFSchema } from '@rjsf/utils';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '@/components/ui/dialog';
import { SchemaForm } from '@/components/forms/schema-form';
import { Alert, AlertTitle, AlertDescription } from '@/components/ui/alert';
import { PageShell } from '@/components/layout/page-shell';
import { NetworkConstellation } from '@/components/layout/network-constellation';
import { useMyItems } from '@/hooks/use-my-items';
import { getStoredActiveProfileId, setStoredActiveProfileId } from '@/lib/active-profile';
import { changedProfileFields, hasProfileChanges } from '@/lib/profile-changes';
import type { DotNetworkSchema } from '@/engine/types';
import { RoleCard } from '@/components/cards/role-card';
import { useNetworkTheme } from '@/theme/theme-provider';
import { useConsentConfig } from '@/hooks/use-consent-config';
import { ConsentCheckbox } from '@/components/actions/consent-checkbox';
import { useAuth } from '@/contexts/auth-context';
import { getServedScope } from '@/lib/served-binding';
import { useNetworkConfigs, useResolvedNetwork } from '@/hooks/use-network-config';
import { useEditItem } from '@/hooks/use-edit-item';
import { useVerificationSettings } from '@/hooks/use-verification-settings';
import {
  buildVerificationFormContext,
  PendingVerificationNote,
  ProfileVerificationPill,
} from '@/components/verification/profile-verification';
import { queryKeys } from '@/lib/query-keys';
import { getStoredSignupDomain, clearStoredSignupDomain } from '@/lib/signup-domain';
import { getUserDomains } from '@/lib/user-api';
import { isGuardianConsentRequiredDomain, toastGuardianSendError } from '@/lib/guardian-consent';
import { GuardianOtpDialog } from '@/components/actions/guardian-otp-dialog';
import { AccountAgeGate } from '@/components/consent/u18/account-age-gate';
import { OwnBirthYearField } from '@/components/forms/own-birth-year-field';
import { useProfileConsentAccept } from '@/hooks/use-profile-consent-accept';
import {
  getU18Status,
  issueProfilePrecreateOtp,
  verifyProfilePrecreateOtp,
  finalizeProfileConsent,
} from '@/lib/consent-api';
import { takePendingChildBirthYear } from '@/lib/pending-child-profile';
import {
  ProfileSubjectFields,
  SELF_SUBJECT,
  childSubject,
  subjectErrors,
  subjectPayload,
  type ProfileSubject,
} from '@/components/forms/profile-subject-fields';
import { apiErrorMessage, isReadableServerMessage, readApiError } from '@/lib/api-error';
import { schemaNodeAt, splitServerFieldErrors } from '@/components/forms/field-error-message';

import {
  createItem,
  updateItem,
  type CreateItemPayload,
  type UpdateItemPayload,
  type EditableItem,
} from '@/lib/item-api';
import { parseLocationFields, buildLocationQueries } from '@dpg/schemas/location_fields';
import { getGeoProvider } from '@/lib/geo/provider';
import { pickPointForForm } from '@/lib/geo/pick-point';
import type { GeoComponents } from '@/lib/geo/types';

function parseNetworkIds(networkEnv: string | undefined): string[] {
  if (!networkEnv) return [];
  return networkEnv.split(',').map(n => n.trim()).filter(Boolean);
}

import { getDomainIcon, formatDomainLabel } from '@/lib/domain-icons';

/** A field's title for the user, else its top-level name in plain words. */
function readableFieldName(schema: unknown, segments: string[]): string {
  const title = schemaNodeAt(schema, segments.slice(0, 1))?.title;
  if (typeof title === 'string' && title.trim()) return title;
  return (segments[0] ?? '')
    .replace(/([a-z\d])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .trim();
}

export function ProfileFormPage() {
  const { t } = useTranslation();
  const location = useLocation();
  const navigate = useNavigate();
  const { id } = useParams();
  const [searchParams] = useSearchParams();
  const { user, signOut } = useAuth();
  const queryClient = useQueryClient();
  const { theme, brand } = useNetworkTheme();
  const { config: consentConfig, isLoading: consentLoading } = useConsentConfig();
  // Shared profile_creation consent accept flow (own profile, or a child's
  // profile with the guardian code), used by the edit-of-draft submit path.
  // Create has its own pre-create guardian code.
  const { accept: acceptProfileConsentFlow, dialogs: consentAcceptDialogs } =
    useProfileConsentAccept();
  const isEdit = !!id;
  // The domains this deployment serves (VITE_SERVED_BINDINGS), or null = all.
  const servedScope = React.useMemo(() => getServedScope(), []);
  // Exactly one served domain ⇒ no picker; that domain is the form's domain.
  const singleServedDomain =
    servedScope && servedScope.domains.length === 1 ? servedScope.domains[0] : null;

  // A single served domain pre-selects the domain (create mode) so the picker
  // step is skipped; with several, the picker is restricted to the served set.
  const [selectedDomain, setSelectedDomain] = React.useState<string | null>(
    () => (!isEdit && singleServedDomain ? singleServedDomain : null),
  );
  const [existingItem, setExistingItem] = React.useState<EditableItem | null>(null);
  // Set by a 412: the profile was saved elsewhere since this form was read, so
  // the next save sends only what this user changed.
  const [savedElsewhere, setSavedElsewhere] = React.useState(false);
  const [initialData, setInitialData] = React.useState<Record<string, unknown> | null>(null);
  const [isSubmitting, setIsSubmitting] = React.useState(false);
  // Lifecycle controls (pause/resume/retire) live on the sidebar's "My
  // Profiles" rows, not in this editor.
  const [formError, setFormError] = React.useState<{ title: string; description?: string } | null>(null);
  const [serverFieldErrors, setServerFieldErrors] = React.useState<Record<string, string> | undefined>();
  // A valid form was submitted while consent/guardian was still pending.
  const [gateAttempted, setGateAttempted] = React.useState(false);
  const [resolvedLocations, setResolvedLocations] = React.useState<
    Array<{ lat: number; lng: number; label?: string; components?: GeoComponents }>
  >([]);
  const [formValid, setFormValid] = React.useState(false);
  // Why the form is invalid, so the hint can tell "required fields missing"
  // from "a value is not valid".
  const [invalidValueCount, setInvalidValueCount] = React.useState(0);
  const [consentChecked, setConsentChecked] = React.useState(false);

  // Who a new profile is for. A child's year parked at sign-up (the child was
  // asked to hand over to a parent or guardian in this tab) opens a new
  // profile on "My child" with the year filled in. Read once, and only when
  // creating: an edit leaves it for the next create.
  const [subject, setSubject] = React.useState<ProfileSubject>(() => {
    const parked = isEdit ? null : takePendingChildBirthYear(user?.sessionScope?.label);
    return parked === null ? SELF_SUBJECT : childSubject(parked);
  });
  // Whether the signed-in account has a stored age. Confirming for a child
  // needs a known adult (`GUARDIAN_MUST_BE_ADULT`), so the year is asked first.
  const [ownerHasAge, setOwnerHasAge] = React.useState<boolean | null>(null);
  // Interstitial at the consent tick, before any OTP is sent, saying the code
  // goes to the parent's or guardian's own phone or email.
  const [guardianConfirmOpen, setGuardianConfirmOpen] = React.useState(false);
  const [guardianOtpOpen, setGuardianOtpOpen] = React.useState(false);
  const [guardianSentTo, setGuardianSentTo] = React.useState<string | undefined>(undefined);
  // The birth year the guardian confirmed for; a different year needs a new code.
  const [guardianVerifiedYear, setGuardianVerifiedYear] = React.useState<number | null>(null);

  // Reset the consent checkbox when the form becomes invalid.
  React.useEffect(() => {
    if (!formValid) setConsentChecked(false);
  }, [formValid]);

  // Clear locations on a domain switch so a prior domain's address is never
  // submitted for a different domain.
  React.useEffect(() => {
    setResolvedLocations([]);
  }, [selectedDomain]);

  // Network from the URL query param, else env config.
  const configuredNetworkIds = React.useMemo(
    () => parseNetworkIds(import.meta.env.VITE_NETWORK_ID),
    []
  );
  const networkFromUrl = searchParams.get('network');

  // Networks list: which network ids are available.
  const {
    data: networksData,
    isError: networksError,
  } = useNetworkConfigs();

  const availableNetworkIds = React.useMemo<string[] | null>(() => {
    if (networksError) return [];
    if (!networksData) return null;
    const filtered =
      configuredNetworkIds.length > 0
        ? networksData.filter((network) => configuredNetworkIds.includes(network.id))
        : networksData;
    return filtered.map((network) => network.id);
  }, [networksData, networksError, configuredNetworkIds]);

  const targetNetworkId = React.useMemo(() => {
    if (servedScope?.network) return servedScope.network;
    if (availableNetworkIds === null) return null;
    if (networkFromUrl && availableNetworkIds.includes(networkFromUrl)) {
      return networkFromUrl;
    }
    return availableNetworkIds[0] ?? null;
  }, [servedScope?.network, availableNetworkIds, networkFromUrl]);

  // Resolved network config ($ref-resolved, cached).
  const { data: resolvedNetwork, isError: resolvedNetworkError } = useResolvedNetwork(targetNetworkId);
  const network = resolvedNetwork;
  const domains = network?.domains ?? [];

  // Existing profile for edit mode.
  const editItem = useEditItem(network, isEdit ? (id ?? null) : null);
  const verificationSettings = useVerificationSettings(network?.id ?? '', selectedDomain ?? undefined);
  const ownVerification = verificationSettings ? editItem.data?.verification : undefined;
  const verificationFormContext = buildVerificationFormContext(verificationSettings, ownVerification, editItem.data?.item_state);

  // Edit-mode loading screen through the networks-list and network-resolve
  // phases and while the item loads. False on a list or resolve error, so the
  // terminal "no networks" / "loading schemas" guards still apply.
  const editLoading =
    isEdit &&
    !networksError &&
    !resolvedNetworkError &&
    !editItem.isSuccess &&
    !editItem.isError;

  // Seed the edit form from the fetched item; redirect on a genuine miss.
  React.useEffect(() => {
    if (!isEdit) return;
    const item = editItem.data;
    if (item) {
      // Seed once per item: a background refetch must not clobber in-progress
      // edits.
      if (existingItem?.item_id === item.item_id) return;
      setExistingItem(item);
      setSelectedDomain(item.item_domain);
      setInitialData(item.item_state);
    } else if (editItem.isSuccess && item === null && !existingItem) {
      toast.error(t('home.toast_profile_not_found'), {
        description: t('profile.toast_not_found_desc'),
      });
      void navigate(`/?network=${resolvedNetwork?.id ?? ''}`);
    } else if (editItem.isError && !existingItem) {
      console.error('Failed to load profile:', editItem.error);
      toast.error(t('profile.toast_load_error'), {
        description: t('profile.toast_load_error_desc'),
      });
    }
  }, [
    isEdit,
    editItem.data,
    editItem.isSuccess,
    editItem.isError,
    editItem.error,
    existingItem,
    resolvedNetwork?.id,
    navigate,
    t,
  ]);

  // The user's role(s) from `user.domains`: the domains they may create
  // profiles in. The server enforces the same set (create_item's DOMAIN_LOCKED
  // guard). Empty falls back to the served set.
  const [userDomains, setUserDomainsState] = React.useState<string[]>([]);
  React.useEffect(() => {
    // A child session cannot read the account's roles; the served set applies.
    if (isEdit || !user || user.sessionScope) return;
    let cancelled = false;
    getUserDomains()
      .then((d) => { if (!cancelled) setUserDomainsState(d); })
      .catch(() => { if (!cancelled) setUserDomainsState([]); });
    return () => { cancelled = true; };
  }, [isEdit, user]);

  // Picker domains: the served set (when scoped), narrowed to the user's roles.
  const selectableDomains = React.useMemo(() => {
    let list = servedScope
      ? domains.filter((d) => servedScope.domains.includes(d.id))
      : domains;
    if (userDomains.length > 0) list = list.filter((d) => userDomains.includes(d.id));
    return list;
  }, [domains, servedScope, userDomains]);

  // Single-role users skip the picker (stored role or single served domain).
  const roleLocked = selectableDomains.length <= 1;
  React.useEffect(() => {
    if (isEdit || selectedDomain || selectableDomains.length !== 1) return;
    setSelectedDomain(selectableDomains[0].id);
  }, [isEdit, selectedDomain, selectableDomains]);

  // Domain confirmed at self-signup, so a new user with no profile is not
  // asked again. One-shot: cleared once consumed so it never leaks into a
  // later profile-creation flow.
  React.useEffect(() => {
    // Wait for the domain list: an empty list on the first render would fail
    // the validity check below and clear the stored value too early.
    if (isEdit || selectedDomain || !targetNetworkId || domains.length === 0) return;
    const stored = getStoredSignupDomain(targetNetworkId);
    if (!stored) return;
    clearStoredSignupDomain(targetNetworkId);
    if (domains.some((d) => d.id === stored)) {
      setSelectedDomain(stored);
    }
  }, [isEdit, selectedDomain, targetNetworkId, domains]);

  // The profile schema for the selected domain.
  const profileSchema = React.useMemo<RJSFSchema | null>(() => {
    if (!selectedDomain || !domains.length) return null;
    const domain = domains.find((d) => d.id === selectedDomain);
    return domain?.item_schemas ? Object.values(domain.item_schemas)[0] : null;
  }, [selectedDomain, domains]);

  // The default item type from the domain config (e.g. "profile_1.0").
  const defaultItemType = React.useMemo<string | null>(() => {
    if (!selectedDomain || !domains.length) return null;
    const domain = domains.find((d) => d.id === selectedDomain);
    const itemTypeKeys = domain?.item_schemas ? Object.keys(domain.item_schemas) : [];
    return itemTypeKeys.length > 0 ? itemTypeKeys[0] : null;
  }, [selectedDomain, domains]);

  // Consent config. `profile_creation` consent is captured on create and on
  // editing a still-draft profile (which promotes it to live).
  const profileDoc = consentConfig?.documents.profile_creation;
  const profileVersion = profileDoc?.versions.find((v) => v.version === profileDoc.current_version);
  const statement = profileVersion?.statement ?? '';
  // The consent tick applies only when the selected domain gates go-live on
  // `consent_required`. Absent config requires it.
  const selectedDomainGates = network?.domains.find(
    (d) => d.id === selectedDomain,
  )?.go_live_required;
  const domainNeedsConsent = selectedDomainGates
    ? selectedDomainGates.includes('consent_required')
    : true;
  // A child signed in as themselves (#1111) never consents: their profile
  // stays a draft until a parent or guardian confirms it from their own sign-in.
  const childSession = user?.sessionScope ?? null;
  const consentRequired = !isEdit && !!statement && domainNeedsConsent && !childSession;

  // Whether this draft already recorded profile_creation consent (a plain
  // cache read of the set home-page's gate populates), so re-opening it does
  // not re-prompt.
  const alreadyConsented = network
    ? queryClient.getQueryData<Set<string>>(queryKeys.profileConsent(network.id))
    : undefined;

  // Create, or editing a draft. A live profile edit never re-captures consent.
  const isDraft = !isEdit || editItem.data?.lifecycle_status === 'draft';
  // Consent is needed when a statement is configured, on the draft path, and
  // this item has not consented yet. Never in a child's own session (above).
  const needsConsent =
    !!statement &&
    isDraft &&
    !(existingItem && alreadyConsented?.has(existingItem.item_id)) &&
    !childSession;

  // A child signed in as themselves (#1111): every profile they create is
  // about them, so there is no "Me / My child" choice and no child contact,
  // only their own year of birth. Their writes carry the guardian's code
  // through the api-client, not the pre-create code below.
  const ownBirthYear = childSession && subject.kind === 'child' ? subject.birthYear : undefined;
  /** A child's draft goes live once a parent or guardian confirms it, signed in as themselves. */
  const childDraftNote = () =>
    childSession
      ? {
          description: t(
            'profile.child_draft_note',
            'A parent or guardian confirms it before it is shown. Ask them to sign in as themselves to do this.',
          ),
        }
      : undefined;

  // A child's profile is offered only on a create on a guardian-gated domain.
  const subjectChoiceShown = Boolean(
    !childSession &&
      !isEdit &&
      network &&
      selectedDomain &&
      isGuardianConsentRequiredDomain(network, selectedDomain),
  );
  const childSelected = subjectChoiceShown && subject.kind === 'child';
  const childBirthYear = childSelected && subject.kind === 'child' ? subject.birthYear : undefined;

  // The account's stored age, read when a child's profile is chosen.
  React.useEffect(() => {
    if (!childSelected || !user || !network) return;
    let cancelled = false;
    getU18Status(network.id)
      .then((s) => { if (!cancelled) setOwnerHasAge(s.hasBirthData); })
      // Unknown on failure: the API refuses the code if no age is stored.
      .catch(() => { if (!cancelled) setOwnerHasAge(null); });
    return () => { cancelled = true; };
  }, [childSelected, user, network]);

  // A child's profile: the consent tick triggers the guardian OTP and "Create
  // profile" stays blocked until it is verified for this birth year.
  const minorGatedCreate = childSelected;
  const guardianVerifiedForCreate =
    childBirthYear !== undefined && guardianVerifiedYear === childBirthYear;

  // Re-arm the guardian gate when the target domain changes.
  React.useEffect(() => {
    setGuardianVerifiedYear(null);
    setGuardianOtpOpen(false);
  }, [selectedDomain]);

  const precreateRef = React.useCallback(
    (birthYear: number) => ({
      network: network?.id ?? '',
      brand: brand === 'standard' ? null : brand,
      item_domain: selectedDomain ?? '',
      subject_birth_year: birthYear,
    }),
    [network?.id, brand, selectedDomain],
  );

  // Issue the pre-create guardian OTP to the signed-in account's own verified
  // phone or email and open its dialog.
  const beginGuardianPrecreate = React.useCallback(async () => {
    if (childBirthYear === undefined) return;
    try {
      const { otpSent, sent_to } = await issueProfilePrecreateOtp(precreateRef(childBirthYear));
      if (otpSent) {
        setGuardianSentTo(sent_to);
        setGuardianOtpOpen(true);
      }
    } catch (err) {
      setConsentChecked(false);
      toastGuardianSendError(err, t, { key: 'profile.error_generic_desc', def: 'Please try again.' });
    }
  }, [childBirthYear, precreateRef, t]);

  const selectedDomainInfo = domains.find((d) => d.id === selectedDomain);
  const DomainIcon = getDomainIcon(selectedDomain, network?.id);
  const roleLabel = formatDomainLabel(selectedDomain, domains);
  // The "why complete your profile" prompt, shown on create or when completing
  // a draft.
  const showCompletionPrompt = !isEdit || editItem.data?.lifecycle_status === 'draft';
  const completionPrompt = selectedDomainInfo?.profile_completion_prompt;

  // App-shell sidebar props: the form renders inside PageShell with the same
  // sidebar as home-page. Any sidebar selection navigates back to home.
  const allNetworks = React.useMemo<DotNetworkSchema[]>(() => {
    if (!networksData) return [];
    return configuredNetworkIds.length > 0
      ? networksData.filter((n) => configuredNetworkIds.includes(n.id))
      : networksData;
  }, [networksData, configuredNetworkIds]);
  const showNetworkSelector = !servedScope && allNetworks.length > 1;
  const { data: myItems } = useMyItems(network ?? null);
  const activeProfileId = getStoredActiveProfileId(network?.id ?? '');
  const userSchemas = React.useMemo<Record<string, RJSFSchema>>(() => {
    if (!network) return {};
    const map: Record<string, RJSFSchema> = {};
    for (const domain of network.domains) {
      const schema = domain.item_schemas ? Object.values(domain.item_schemas)[0] : undefined;
      if (schema) map[domain.id] = schema;
    }
    return map;
  }, [network]);

  // Back / Cancel: in a multi-role create flow, step back to the role picker;
  // otherwise return home.
  const handleBack = React.useCallback(() => {
    if (selectedDomain && !isEdit && !roleLocked && !singleServedDomain) {
      setSelectedDomain(null);
    } else {
      void navigate(`/?network=${resolvedNetwork?.id ?? ''}`);
    }
  }, [selectedDomain, isEdit, roleLocked, singleServedDomain, navigate, resolvedNetwork?.id]);

  const handleSidebarNetworkSelect = React.useCallback(
    (networkId: string) => navigate(`/?network=${networkId}`),
    [navigate],
  );
  const handleSidebarDomainSelect = React.useCallback(
    (domainId: string | null) =>
      navigate(
        domainId
          ? `/?network=${resolvedNetwork?.id ?? ''}&domain=${domainId}`
          : `/?network=${resolvedNetwork?.id ?? ''}`,
      ),
    [navigate, resolvedNetwork?.id],
  );
  const handleSidebarProfileChange = React.useCallback(
    (profileId: string) => {
      if (network?.id) setStoredActiveProfileId(network.id, profileId);
      void navigate(`/?network=${resolvedNetwork?.id ?? ''}`);
    },
    [network?.id, navigate, resolvedNetwork?.id],
  );
  const handleProfilesChanged = React.useCallback(() => {
    if (network) void queryClient.invalidateQueries({ queryKey: queryKeys.myItems(network.id) });
  }, [network, queryClient]);

  // Network-level instance URL and schema URL for the selected domain.
  const handleSubmit = async (data: Record<string, unknown>) => {
    if (!selectedDomain || !network) return;

    // Nothing to save on a live/paused profile. A draft always goes through: the
    // save re-runs the go-live check, which is how a draft parked by the live
    // profile limit is published once a slot frees (the API sends no "updated"
    // email/SMS when nothing changed).
    if (
      isEdit &&
      !isDraft &&
      resolvedLocations.length === 0 &&
      !hasProfileChanges(data, initialData)
    ) {
      toast.info(t('profile.toast_no_changes'), {
        description: t('profile.toast_no_changes_desc'),
      });
      return;
    }

    setIsSubmitting(true);
    setFormError(null);
    setServerFieldErrors(undefined);

    try {
      // Resolve coordinates client-side with the same geocoder as the
      // autocomplete: from the picked suggestion(s), else the typed text. The
      // exact point is sent; for a private field the server jitters it
      // (100–250 m) before storing.
      const toPoint = (
        lat: number,
        lng: number,
        label: string | undefined,
      ): { lat: number; lng: number; label?: string } => (label ? { lat, lng, label } : { lat, lng });

      let item_locations: Array<{ lat: number; lng: number; label?: string }> = [];

      // Multi-value picks carry their row label; a single-field pick does not.
      const pickedByLabel = new Map(
        resolvedLocations.flatMap((p) => (p.label ? [[p.label, p] as const] : [])),
      );

      if (resolvedLocations.length > 0 && pickedByLabel.size === 0) {
        // A suggestion was picked in the single-value widget.
        for (const place of resolvedLocations) {
          item_locations.push(toPoint(place.lat, place.lng, place.label));
        }
      } else if (profileSchema) {
        // Geocode the marked field(s) from the typed text, except multi-value
        // rows that already have a picked point.
        const { primary } = parseLocationFields(profileSchema as Record<string, unknown>);
        const queries = buildLocationQueries(data, primary);
        // In parallel; results keep the queries' order.
        const provider = getGeoProvider();
        const points = await Promise.all(
          queries.map(async ({ query, label }) => {
            const picked = label ? pickedByLabel.get(label) : undefined;
            if (picked) return picked;
            const [best] = await provider.suggest(query);
            return best ? pickPointForForm(provider, best) : null;
          }),
        );
        points.forEach((point, i) => {
          if (point) item_locations.push(toPoint(point.lat, point.lng, queries[i].label));
        });
      }

      if (isEdit && existingItem) {
        // After a 412, only the fields changed since the edit started, laid on
        // the reloaded profile, so another device's edits to the rest survive.
        const onlyChanged = savedElsewhere && initialData !== null;
        const item_state = onlyChanged ? changedProfileFields(data, initialData) : data;
        const updatePayload: UpdateItemPayload = { item_state };

        // Omit item_locations when empty (e.g. a private field shown as "***"
        // with no new suggestion), so the server keeps the stored coordinate
        // instead of overwriting it with []. After a 412, also when the user
        // touched no location, so the other device's location stands.
        const primaryField = profileSchema
          ? parseLocationFields(profileSchema as Record<string, unknown>).primary?.field
          : undefined;
        const locationTouched =
          !onlyChanged || resolvedLocations.length > 0 || (primaryField !== undefined && primaryField in item_state);
        if (item_locations.length > 0 && locationTouched) {
          updatePayload.item_locations = item_locations;
        }

        const updated = await updateItem(existingItem.item_id, updatePayload, existingItem.etag);
        // Bust the by-id caches for this item, or re-opening the editor within
        // the own-data stale window seeds the form from the pre-edit copy and
        // the seed-once guard pins it. removeQueries for editItem (nothing
        // stale to seed from); itemDetail can just be invalidated.
        queryClient.removeQueries({
          queryKey: queryKeys.editItem(network.id, existingItem.item_id),
        });
        void queryClient.invalidateQueries({
          queryKey: queryKeys.itemDetail(network.id, existingItem.item_id),
        });

        // Refresh the browse / my-items lists. When a draft is about to be
        // promoted via consent below, do not invalidate my-items here: the
        // refetch of the still-draft status would win the race and the sidebar
        // would show "Draft". The accept flow's onDone invalidates instead.
        const refreshLists = () => {
          void queryClient.invalidateQueries({ queryKey: queryKeys.myItems(network.id) });
          void queryClient.invalidateQueries({ queryKey: ['browse-items', network.id] });
        };

        // Editing a draft with a configured statement: record profile_creation
        // consent, which promotes it to live. `onDone` runs immediately for an
        // adult, or after guardian OTP success for a minor on a gated domain;
        // list refresh and navigation are deferred to it.
        if (needsConsent && profileDoc) {
          await acceptProfileConsentFlow({
            network: network.id,
            brand: brand === 'standard' ? null : brand,
            item: {
              item_id: existingItem.item_id,
              item_domain: selectedDomain,
              item_type: existingItem.item_type,
            },
            version: profileDoc.current_version,
            isMinor: existingItem.subject_is_minor === true,
            onDone: () => {
              refreshLists();
              void navigate(`/?network=${resolvedNetwork?.id ?? ''}`);
            },
          });
          return;
        }

        // Plain edit (live, or no statement configured): refresh the lists now.
        refreshLists();
        if (updated.lifecycle_status === 'draft') {
          toast.warning(t('profile.toast_saved_as_draft'), childDraftNote());
        } else {
          toast.success(t('profile.toast_updated'), {
            description: t('profile.toast_updated_desc'),
          });
        }
      } else {
        const createPayload: CreateItemPayload = {
          item_network: network.id,
          item_domain: selectedDomain,
          item_type: defaultItemType ?? 'profile',
          item_state: data,
        };

        createPayload.item_locations = item_locations;
        if (childSelected) Object.assign(createPayload, subjectPayload(subject));
        if (childSession && ownBirthYear !== undefined) createPayload.subject_birth_year = ownBirthYear;

        if (consentRequired && profileDoc) {
          createPayload.consent = {
            category: 'profile_creation',
            version: profileDoc.current_version,
            brand: brand === 'standard' ? null : brand,
          };
        }

        const created = await createItem(createPayload);
        // Make the new profile the active one so home selects it and the
        // discover list anchors to it.
        setStoredActiveProfileId(network.id, created.item_id);
        // my-items / browse-items invalidation runs after
        // finalizeProfileConsent below: a minor's item is created `draft` and
        // only flips to `live` there.
        if (consentRequired && profileDoc) {
          // Optimistically add the item to the profileConsent cache: the query
          // is stale-while-revalidate, so a plain invalidate would let the home
          // gate read the old set and re-prompt.
          queryClient.setQueryData<Set<string>>(
            queryKeys.profileConsent(network.id),
            (prev) => new Set([...(prev ?? []), created.item_id]),
          );
        }
        // A child's profile: consume the pre-create token the guardian verified
        // to record guardian profile_creation consent and promote the fresh
        // draft to live.
        // A profile that came back as a draft stayed one: say so instead of "you're visible".
        let keptDraft = created.lifecycle_status === 'draft';
        let draftNote: string | undefined;
        if (minorGatedCreate) {
          const finalized = await finalizeProfileConsent({
            network: network.id,
            brand: brand === 'standard' ? null : brand,
            item_domain: selectedDomain,
            item_type: defaultItemType ?? 'profile',
            item_id: created.item_id,
          });
          // The guardian promotion is where a minor's profile meets the live limit.
          keptDraft = finalized.message !== undefined;
          draftNote = finalized.message;
        }
        // Invalidate after the minor promotion above, so my-items does not
        // refetch the still-draft status.
        void queryClient.invalidateQueries({ queryKey: queryKeys.myItems(network.id) });
        // Network-level prefix of the browse-items key: invalidates every
        // domain's browse cache for this network.
        void queryClient.invalidateQueries({ queryKey: ['browse-items', network.id] });
        if (keptDraft) {
          toast.warning(
            t('profile.toast_saved_as_draft'),
            draftNote ? { description: draftNote } : childDraftNote(),
          );
        } else {
          toast.success(t('profile.toast_created'), {
            description: t('profile.toast_created_desc'),
          });
        }
      }

      void navigate(`/?network=${resolvedNetwork?.id ?? ''}`);
    } catch (err: unknown) {
      console.error('Failed to save profile:', err);

      const info = readApiError(err);
      const status = info.status;

      const split = splitServerFieldErrors(info.fields ?? {}, profileSchema, data);
      const onForm = split.onForm;
      const offForm = split.offForm.map((path) => readableFieldName(profileSchema, path.split('.').filter(Boolean)));

      if (offForm.length > 0) {
        const names = [...new Set(offForm)];
        // The form has no field to show these on, so they go in the banner.
        if (Object.keys(onForm).length > 0) setServerFieldErrors(onForm);
        setFormError({
          title: isEdit ? t('profile.error_update_failed') : t('profile.error_create_failed'),
          description: t(
            'profile.error_fields_not_in_form',
            'Some saved details cannot be changed in this form ({{fields}}). Please contact support.',
            { fields: names.join(', ') },
          ),
        });
      } else if (Object.keys(onForm).length > 0) {
        // Field messages go under their fields; no banner.
        setServerFieldErrors(onForm);
      } else if (status === 403 && info.code === 'UNSERVED_DOMAIN_BINDING') {
        setFormError({
          title: t('profile.error_role_unavailable'),
          description: isReadableServerMessage(info.message)
            ? info.message
            : t('profile.error_role_unavailable_fallback_desc'),
        });
      } else if (status === 401) {
        const redirectTo = `${location.pathname}${location.search}`;
        toast.error(t('profile.toast_sign_in'), {
          description: t('profile.toast_sign_in_desc'),
        });
        void navigate(`/auth/login?redirect=${encodeURIComponent(redirectTo)}`);
      } else if (status === 412 && isEdit && existingItem) {
        // Saved elsewhere since this form was read. Take the new version so the
        // next save lands on it, and keep what the user typed: the form is not
        // re-seeded from the reloaded copy.
        const fresh = await editItem.refetch();
        if (fresh.data) setExistingItem(fresh.data);
        setSavedElsewhere(true);
        setFormError({
          title: t('profile.error_changed_elsewhere'),
          description: t('profile.error_changed_elsewhere_desc'),
        });
      } else if (info.code === 'PROFILE_LIMIT_REACHED') {
        // A toast, not the banner: the banner sits at the top of a long form,
        // out of sight of the Save button that triggered it.
        toast.error(isEdit ? t('profile.error_update_failed') : t('profile.error_create_failed'), {
          description: apiErrorMessage(err, t, t('profile.error_generic_desc')),
        });
      } else if (status === 409 && info.code === 'ITEM_ALREADY_EXISTS') {
        // Match on the code, not the bare 409: PROFILE_LIMIT_REACHED,
        // REQUIRED_FIELD_LOCKED_WHILE_LIVE and ITEM_RETIRED are 409s too, and
        // only a genuine duplicate is "already exists". Other 409s fall through
        // to the server's own message below.
        setFormError({
          title: t('profile.error_already_exists'),
          description: t('profile.error_already_exists_desc'),
        });
      } else {
        setFormError({
          title: isEdit ? t('profile.error_update_failed') : t('profile.error_create_failed'),
          description: apiErrorMessage(err, t, t('profile.error_generic_desc')),
        });
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  if (availableNetworkIds === null || editLoading) {
    return (
      <div className="flex h-svh items-center justify-center">
        <p className="text-muted-foreground">
          {editLoading ? t('profile.loading_profile') : t('profile.loading_schemas')}
        </p>
      </div>
    );
  }

  if (!targetNetworkId) {
    return (
      <div className="flex h-svh items-center justify-center">
        <p className="text-muted-foreground">{t('profile.no_networks')}</p>
      </div>
    );
  }

  if (!network) {
    return (
      <div className="flex h-svh items-center justify-center">
        <p className="text-muted-foreground">{t('profile.loading_schemas')}</p>
      </div>
    );
  }

  // Shared sidebar wiring for the role picker and the form; every selection
  // navigates back to home.
  const shellSidebarProps = {
    networks: showNetworkSelector ? allNetworks : [],
    selectedNetwork: targetNetworkId,
    onNetworkSelect: handleSidebarNetworkSelect,
    domains,
    selectedDomain: null as string | null,
    onDomainSelect: handleSidebarDomainSelect,
    myItems,
    activeProfileId,
    onActiveProfileChange: handleSidebarProfileChange,
    onProfilesChanged: handleProfilesChanged,
    userSchemas,
    // Nothing to browse on a form: hide the domain selector group and label
    // the return control "Browse".
    hideBrowse: true,
    backLabel: t('nav.browse_group'),
  };

  // Domain selection step.
  if (!selectedDomain && !isEdit) {
    return (
      <PageShell
        variant="form"
        title={t('profile.create_heading')}
        onBack={handleBack}
        {...shellSidebarProps}
      >
        <div className="mx-auto max-w-[1040px] pb-24">
          <div className="mb-6">
            <p className="mb-2 inline-flex items-center rounded-full bg-primary/10 px-2.5 py-0.5 text-[10px] font-semibold uppercase tracking-[0.18em] text-primary">
              {theme.portalLabel}
            </p>
            <p className="text-muted-foreground mt-1">{t('profile.choose_role')}</p>
            <p className="text-sm text-muted-foreground/80 mt-2">{theme.subline}</p>
          </div>
          <div data-tour="role-picker" className="grid gap-4 sm:grid-cols-2">
            {selectableDomains.map((domain, idx) => {
              const Icon = getDomainIcon(domain.id, network?.id);
              const label = formatDomainLabel(domain.id, [domain]);
              return (
                <RoleCard
                  key={domain.id}
                  icon={Icon}
                  title={label}
                  description={domain.description ?? ''}
                  onClick={() => setSelectedDomain(domain.id)}
                  variant={idx % 2 === 0 ? 'primary' : 'secondary'}
                />
              );
            })}
          </div>
        </div>
      </PageShell>
    );
  }

  // When consent is captured (create, or promoting a draft) the primary action
  // publishes; otherwise it is a plain create/update.
  const editPrimaryLabel = isEdit ? t('profile.btn_update') : t('profile.btn_create');
  const primaryLabel = needsConsent
    ? t('profile.btn_save_publish')
    : editPrimaryLabel;
  // Consent and guardian steps that must finish before a valid form is sent.
  const consentPending = isEdit ? isDraft && consentLoading : consentLoading;
  const gateBlocked =
    consentPending ||
    (needsConsent && !consentChecked) ||
    (!isEdit && minorGatedCreate && !guardianVerifiedForCreate) ||
    (childSelected && Object.keys(subjectErrors(subject)).length > 0) ||
    (!isEdit && childSession !== null && ownBirthYear === undefined);
  // Only a request in flight disables Submit; a click otherwise shows what is missing.
  const submitDisabled = isSubmitting || consentPending;
  const consentError =
    gateAttempted && needsConsent && !consentChecked
      ? t('profile.consent_required_error', 'Tick the box to agree before you continue.')
      : undefined;

  // Action bar in PageShell's pinned footer, not sticky inside the scroll area
  // (which floated mid-content and added a second scrollbar). The submit is
  // `type=submit form=profile-form`, so it still drives SchemaForm from
  // outside its DOM subtree.
  const actionBar = (
    <div data-testid="profile-action-bar" className="mx-auto max-w-[1040px] space-y-3 px-4 py-3 sm:px-6">
      {/* Consent gets its own full-width row above the buttons. Shown for
          create and edit-of-draft; an edit-of-draft child's profile gets the
          guardian code from the accept hook. */}
      {formValid && needsConsent && (
        <div className="space-y-2">
          <ConsentCheckbox
            text={statement}
            checked={consentChecked}
            error={consentError}
            onCheckedChange={(v) => {
              setConsentChecked(v);
              if (v && minorGatedCreate && !guardianVerifiedForCreate) {
                // The year comes first: the code is for this child's year.
                if (childBirthYear === undefined) {
                  setConsentChecked(false);
                  setGateAttempted(true);
                  document.getElementById('child-birth-year')?.focus();
                  return;
                }
                setGuardianConfirmOpen(true);
              }
            }}
          />
          {!isEdit && minorGatedCreate && consentChecked && (
            <p
              className={gateAttempted && !guardianVerifiedForCreate ? 'text-sm text-destructive' : 'text-sm text-muted-foreground'}
              role={gateAttempted && !guardianVerifiedForCreate ? 'alert' : undefined}
            >
              {guardianVerifiedForCreate
                ? t('u18.child_verified_for_create', "Confirmed. You can now create your child's profile.")
                : t('u18.child_pending_for_create', "Confirm with the code we send to your phone or email before you create your child's profile.")}
            </p>
          )}
        </div>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <div className="text-sm">
          {formValid ? (
            <span className="text-emerald-600">{t('profile.required_complete')}</span>
          ) : (
            <span className="text-amber-700">
              {invalidValueCount > 0
                ? t('profile.fix_invalid_hint')
                : t('profile.fill_required_hint')}
            </span>
          )}
        </div>
        <div className="ml-auto flex items-center gap-2">
          <Button variant="ghost" onClick={handleBack}>
            {t('common.cancel')}
          </Button>
          <button
            type="submit"
            form="profile-form"
            disabled={submitDisabled}
            className="h-11 rounded-md bg-brand-cta px-5 font-semibold text-white disabled:opacity-50"
          >
            {primaryLabel}
          </button>
        </div>
      </div>
    </div>
  );

  return (
    <PageShell
      variant="form"
      // No app-bar title: the hero strip below shows the role heading.
      onBack={handleBack}
      footerSlot={actionBar}
      {...shellSidebarProps}
    >
      <div className="mx-auto max-w-[1040px]">
        {/* Branded hero strip, flush above the form card; its heading is the
            page's <h1>. */}
        <div data-tour="profile-hero" className="relative overflow-hidden rounded-t-xl bg-primary">
          <div className="pointer-events-none absolute inset-0 opacity-15">
            <NetworkConstellation className="h-full w-full" />
          </div>
          <div className="pointer-events-none absolute inset-0 bg-gradient-to-r from-black/50 via-black/20 to-transparent" />
          <div className="relative z-10 flex items-center gap-4 px-5 pb-6 pt-6 sm:px-6">
            <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-xl bg-white/20 backdrop-blur-sm ring-1 ring-white/20">
              <DomainIcon className="h-6 w-6 text-white" />
            </div>
            <div className="min-w-0">
              <p className="text-[10px] font-semibold uppercase tracking-[0.18em] text-white/50">
                {theme.portalLabel}
              </p>
              <h1 className="text-xl font-bold text-white leading-tight truncate">
                {isEdit ? t('profile.edit_role_heading', { role: roleLabel }) : t('profile.create_role_heading', { role: roleLabel })}
              </h1>
              <p className="mt-0.5 text-xs text-white/70 leading-snug">
                {selectedDomainInfo?.description ?? t('profile.fill_details')}
              </p>
              <ProfileVerificationPill verification={ownVerification} />
            </div>
          </div>
        </div>

        {/* Form card, flush to the hero strip. */}
        <Card className="rounded-t-none border-t-0 shadow-lg">
          <CardContent className="pt-6">
            <PendingVerificationNote verification={ownVerification} />
            {/* "Why complete your profile" prompt: per-domain from network.json,
                with a generic i18n fallback. */}
            {showCompletionPrompt && selectedDomain && (
              <div className="mb-5 rounded-lg border border-brand-cta/30 bg-brand-cta/[0.06] p-4">
                <p className="text-sm font-semibold text-foreground">
                  {completionPrompt?.heading ?? t('profile.completion_prompt_default_heading')}
                </p>
                <p className="mt-1 text-sm text-muted-foreground">
                  {completionPrompt?.body ?? t('profile.completion_prompt_default_body')}
                </p>
              </div>
            )}

            {formError && (
              <Alert variant="destructive" className="mb-4">
                <OctagonX className="h-4 w-4" />
                <AlertTitle>{formError.title}</AlertTitle>
                {formError.description && <AlertDescription>{formError.description}</AlertDescription>}
              </Alert>
            )}

            {childSession && !isEdit && (
              <OwnBirthYearField
                value={ownBirthYear}
                showError={gateAttempted}
                disabled={isSubmitting}
                onChange={(year) => setSubject(childSubject(year))}
              />
            )}

            {subjectChoiceShown && (
              <ProfileSubjectFields
                value={subject}
                showErrors={gateAttempted}
                disabled={isSubmitting}
                onChange={(next) => {
                  // A new year or a switch to "Me" needs consent ticked again,
                  // so the code is asked for the profile actually sent.
                  const nextYear = next.kind === 'child' ? next.birthYear : undefined;
                  if (next.kind !== subject.kind || nextYear !== childBirthYear) setConsentChecked(false);
                  setSubject(next);
                }}
              />
            )}

            {profileSchema && (
              <SchemaForm
                id="profile-form"
                schema={profileSchema}
                onSubmit={(data) => {
                  if (gateBlocked) {
                    setGateAttempted(true);
                    return;
                  }
                  void handleSubmit(data);
                }}
                serverErrors={serverFieldErrors}
                disabled={isSubmitting}
                formData={initialData ?? undefined}
                hideSubmit
                onValidityChange={(valid, detail) => {
                  setFormValid(valid);
                  setInvalidValueCount(detail?.invalidValues ?? 0);
                }}
                // The hero is the <h1>, so section titles are <h2>.
                sectionHeadingLevel={2}
                domainId={selectedDomain ?? undefined}
                networkId={network?.id}
                formContext={{
                  verification: verificationFormContext,
                  onLocationResolved: (
                    place: { lat: number; lng: number; components?: GeoComponents } | null,
                  ) => setResolvedLocations(place ? [place] : []),
                  onLocationsResolved: (coords: Array<{ lat: number; lng: number; label?: string }>) => setResolvedLocations(coords),
                }}
              />
            )}

          </CardContent>
        </Card>

        {/* Interstitial: says where the code goes before it is sent.
            Confirming issues the guardian OTP. */}
        <Dialog
          open={guardianConfirmOpen}
          onOpenChange={(open) => {
            if (open) return;
            setGuardianConfirmOpen(false);
            // Backed out: untick so re-ticking re-opens this notice.
            if (!guardianVerifiedForCreate) setConsentChecked(false);
          }}
        >
          <DialogContent className="max-h-[90dvh] overflow-y-auto">
            <DialogHeader>
              <DialogTitle>
                {t('profile.child_confirm_title', 'Confirm you are the parent or guardian')}
              </DialogTitle>
              <DialogDescription>
                {t(
                  'profile.child_confirm_desc',
                  "We will send a one-time code to your own phone or email. Enter it to confirm you agree to this profile for your child.",
                )}
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button
                variant="outline"
                onClick={() => {
                  setGuardianConfirmOpen(false);
                  setConsentChecked(false);
                }}
              >
                {t('common.cancel', 'Cancel')}
              </Button>
              <Button
                onClick={() => {
                  setGuardianConfirmOpen(false);
                  void beginGuardianPrecreate();
                }}
              >
                {t('profile.child_confirm_proceed', 'Send me the code')}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>

        {/* Pre-create guardian OTP, verified before the profile row is written. */}
        <GuardianOtpDialog
          open={guardianOtpOpen}
          purpose={{ kind: 'profile' }}
          sentTo={guardianSentTo}
          onOpenChange={(open) => {
            if (open) return;
            setGuardianOtpOpen(false);
            // Closed without verifying: untick consent so re-ticking re-issues
            // the OTP (otherwise create stays disabled).
            if (!guardianVerifiedForCreate) setConsentChecked(false);
          }}
          onLogout={() => { void signOut(); }}
          onSubmitOtp={async (otp) => {
            // Throws on an invalid/expired code; the dialog shows the error
            // inline and stays open.
            if (childBirthYear === undefined) return;
            await verifyProfilePrecreateOtp({ ...precreateRef(childBirthYear), otp });
            setGuardianVerifiedYear(childBirthYear);
            setGuardianOtpOpen(false);
          }}
        />

        {/* Confirming for a child needs the account holder's own year of birth. */}
        {childSelected && ownerHasAge === false && network && (
          <AccountAgeGate
            network={network.id}
            onAdult={() => setOwnerHasAge(true)}
            onSignOut={() => { void signOut(); }}
          />
        )}

        {/* Guardian OTP dialog for the edit-of-draft consent path. */}
        {consentAcceptDialogs}
      </div>
    </PageShell>
  );
}
