import { useState, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import type { RJSFSchema } from '@rjsf/utils';
import type { DotNetworkDomain, DotNetworkSchema } from '@/engine/types';
import type { Item } from '@/lib/item-api';
import {
  Sidebar as ShadcnSidebar,
  SidebarContent,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarHeader,
  SidebarSeparator,
} from '@/components/ui/sidebar';
import { SidebarBrandFooter } from './sidebar-brand-footer';
import { PortalHeader } from './portal-header';
import { LayoutGrid, Plus, Network, ChevronRight, Activity } from 'lucide-react';
import { ProfileVerificationIcon } from '@/components/verification/profile-verification';
import { usePendingActionsCount } from '@/hooks/use-actions';
import { getServedScope } from '@/lib/served-binding';

interface AppSidebarProps {
  networks?: DotNetworkSchema[];
  selectedNetwork?: string | null;
  onNetworkSelect?: (networkId: string) => void;
  domains: DotNetworkDomain[];
  selectedDomain: string | null;
  onDomainSelect: (domainId: string | null) => void;
  currentDomainLabel?: string;
  myItems?: Item[];
  activeProfileId?: string | null;
  onActiveProfileChange?: (profileId: string) => void;
  onProfilesChanged?: () => void;
  userSchemas?: Record<string, RJSFSchema>;
  /** Hide the Browse (domain selector) group. */
  hideBrowse?: boolean;
}

import { getDomainIcon, formatDomainLabel } from '@/lib/domain-icons';
import { ProfileRowActions } from './profile-row-actions';

function findTitleField(schema: RJSFSchema): string | null {
  if (!schema.properties) return null;
  const candidates = ['name', 'full_name', 'title', 'provider_id', 'learner_id', 'student_id'];
  for (const key of candidates) {
    if (key in schema.properties) return key;
  }
  return Object.keys(schema.properties)[0] ?? null;
}

/** Whether the domain gates go-live on profile consent; absent config requires it. */
function domainGatesOnConsent(
  network: { domains?: ReadonlyArray<{ id: string; go_live_required?: readonly string[] }> } | undefined,
  domainId: string,
): boolean {
  const gates = network?.domains?.find((d) => d.id === domainId)?.go_live_required;
  return gates ? gates.includes('consent_required') : true;
}

function PendingActionsBadge() {
  const { data: count = 0 } = usePendingActionsCount();
  if (count === 0) return null;
  return (
    <span className="ml-auto shrink-0 rounded-full bg-primary px-1.5 py-0.5 text-[10px] font-semibold text-primary-foreground leading-none">
      {count > 99 ? '99+' : count}
    </span>
  );
}

/**
 * Which domain's `my_items_label` (network.json) titles the "My items" group,
 * e.g. "My Jobs". The viewer's own profiles decide when they share one domain;
 * otherwise a portal serving a single domain (VITE_SERVED_BINDINGS) decides,
 * so signed-out visitors get it too. Own profiles win, since the two can
 * disagree while a mis-routed user is bounced to the right portal.
 */
export function resolveMyItemsDomainId(
  profileDomainIds: string[],
  servedDomainIds: string[] | null,
): string | null {
  if (profileDomainIds.length === 1) return profileDomainIds[0];
  if (profileDomainIds.length > 1) return null; // mixed: the generic label
  return servedDomainIds && servedDomainIds.length === 1 ? servedDomainIds[0] : null;
}

/**
 * The roles a profile names the viewer in, in words ("hiring manager"), or
 * null when the viewer owns it. Consent stays with the owner, so the page
 * never asks a named contact for it.
 */
export function namedContactRoleLabel(item: Pick<Item, 'access' | 'named_contact_roles'>): string | null {
  if (item.access !== 'named_contact') return null;
  const roles = (item.named_contact_roles ?? []).map((role) => role.replaceAll('_', ' '));
  return roles.length > 0 ? roles.join(', ') : null;
}

export function AppSidebar({
  networks = [],
  selectedNetwork,
  onNetworkSelect,
  domains,
  selectedDomain,
  onDomainSelect,
  myItems = [],
  activeProfileId,
  onActiveProfileChange,
  onProfilesChanged,
  userSchemas,
  hideBrowse = false,
}: Readonly<AppSidebarProps>) {
  const navigate = useNavigate();
  const { t } = useTranslation();

  const profilesByDomain = myItems.reduce<Record<string, Item[]>>((acc, item) => {
    const key = item.item_domain;
    if (!acc[key]) acc[key] = [];
    acc[key].push(item);
    return acc;
  }, {});

  const domainKeys = Object.keys(profilesByDomain);

  const labelDomainId = resolveMyItemsDomainId(domainKeys, getServedScope()?.domains ?? null);
  const myItemsGroupLabel =
    domains.find((d) => d.id === labelDomainId)?.my_items_label ??
    t('nav.my_profiles_group');

  const activeDomain = myItems.find((i) => i.item_id === activeProfileId)?.item_domain ?? null;

  // Opens the active profile's domain, or all when there is none.
  const [expandedDomains, setExpandedDomains] = useState<Set<string>>(() => {
    if (activeDomain) return new Set([activeDomain]);
    return new Set(domainKeys);
  });

  // Expand the active profile's domain when it changes.
  useEffect(() => {
    if (activeDomain) {
      setExpandedDomains((prev) => {
        if (prev.has(activeDomain)) return prev;
        return new Set([...prev, activeDomain]);
      });
    }
  }, [activeDomain]);

  function toggleDomain(domainId: string) {
    setExpandedDomains((prev) => {
      const next = new Set(prev);
      if (next.has(domainId)) {
        next.delete(domainId);
      } else {
        next.add(domainId);
      }
      return next;
    });
  }

  const showNetworkSelector = networks.length > 0;

  return (
    <ShadcnSidebar>
      <SidebarHeader className="flex h-14 justify-center border-b px-4">
        <PortalHeader />
      </SidebarHeader>
      <SidebarContent>
        <nav aria-label={t('nav.primary_label')} className="flex min-h-0 flex-1 flex-col gap-2">
        {showNetworkSelector && (
          <SidebarGroup>
            <SidebarGroupLabel>{t('nav.networks_group')}</SidebarGroupLabel>
            <SidebarGroupContent>
              <SidebarMenu>
                {networks.map((network) => (
                  <SidebarMenuItem key={network.id}>
                    <SidebarMenuButton
                      isActive={selectedNetwork === network.id}
                      onClick={() => onNetworkSelect?.(network.id)}
                    >
                      <Network className="h-4 w-4" />
                      <span>{network.display_name || network.id}</span>
                    </SidebarMenuButton>
                  </SidebarMenuItem>
                ))}
              </SidebarMenu>
            </SidebarGroupContent>
          </SidebarGroup>
        )}
        {showNetworkSelector && <SidebarSeparator />}
        {/* Shown only with more than one browsable domain; with one there is
            no choice to make. */}
        {!hideBrowse && domains.length > 1 && (
          <>
            <SidebarGroup>
              <SidebarGroupLabel>{t('nav.browse_group')}</SidebarGroupLabel>
              <SidebarGroupContent>
                <SidebarMenu>
                  <SidebarMenuItem>
                    <SidebarMenuButton
                      isActive={selectedDomain === null}
                      onClick={() => onDomainSelect(null)}
                    >
                      <LayoutGrid className="h-4 w-4" />
                      <span>{t('common.all')}</span>
                    </SidebarMenuButton>
                  </SidebarMenuItem>
                  {domains.map((domain) => {
                    const Icon = getDomainIcon(domain.id, selectedNetwork);
                    const label = formatDomainLabel(domain.id, domains);
                    return (
                      <SidebarMenuItem key={domain.id}>
                        <SidebarMenuButton
                          isActive={selectedDomain === domain.id}
                          onClick={() => onDomainSelect(domain.id)}
                          title={domain.description}
                        >
                          <Icon className="h-4 w-4" />
                          <span>{label}</span>
                        </SidebarMenuButton>
                      </SidebarMenuItem>
                    );
                  })}
                </SidebarMenu>
              </SidebarGroupContent>
            </SidebarGroup>
            <SidebarSeparator />
          </>
        )}
        {/* Only the profile list scrolls; the groups around it stay in place. */}
        <SidebarGroup className="min-h-0 flex-1">
          <SidebarGroupLabel>{myItemsGroupLabel}</SidebarGroupLabel>
          <SidebarGroupContent className="flex min-h-0 flex-1 flex-col">
            {domainKeys.length === 0 ? (
              <SidebarMenu>
                <SidebarMenuItem>
                  <SidebarMenuButton onClick={() => navigate(`/profile/new?network=${selectedNetwork ?? ''}`)}>
                    <Plus className="h-4 w-4" />
                    <span>{t('nav.create_profile')}</span>
                  </SidebarMenuButton>
                </SidebarMenuItem>
              </SidebarMenu>
            ) : (
              <div className="flex min-h-0 flex-1 flex-col gap-1">
                {/* Above the list, so it stays reachable however many profiles there are. */}
                <SidebarMenu className="mb-1">
                  <SidebarMenuItem>
                    <SidebarMenuButton onClick={() => navigate(`/profile/new?network=${selectedNetwork ?? ''}`)}>
                      <Plus className="h-4 w-4" />
                      <span>{t('nav.create_profile')}</span>
                    </SidebarMenuButton>
                  </SidebarMenuItem>
                </SidebarMenu>
                <div className="min-h-0 flex-1 space-y-1 overflow-y-auto">
                  {domainKeys.map((domainId) => {
                    const profiles = profilesByDomain[domainId];
                    const Icon = getDomainIcon(domainId, selectedNetwork);
                    const label = formatDomainLabel(domainId, domains);
                    // A single domain group needs no accordion header.
                    const singleGroup = domainKeys.length === 1;
                    const isExpanded = singleGroup || expandedDomains.has(domainId);
                    const hasActiveProfile = profiles.some((p) => p.item_id === activeProfileId);

                    return (
                      <div key={domainId}>
                        {/* Accordion header, only with several groups. */}
                        {!singleGroup && (
                          <button
                            onClick={() => toggleDomain(domainId)}
                            className={[
                              'flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-sm transition-colors',
                              'hover:bg-sidebar-accent hover:text-sidebar-accent-foreground',
                              hasActiveProfile
                                ? 'font-semibold text-primary'
                                : 'text-sidebar-foreground/70',
                            ].join(' ')}
                          >
                            <Icon className="h-3.5 w-3.5 shrink-0" />
                            <span className="flex-1 truncate text-left">{label}</span>
                            <span className="text-xs text-muted-foreground tabular-nums">
                              {profiles.length}
                            </span>
                            <ChevronRight
                              className={[
                                'h-3.5 w-3.5 shrink-0 transition-transform duration-200',
                                isExpanded ? 'rotate-90' : '',
                              ].join(' ')}
                            />
                          </button>
                        )}

                        {/* Accordion body */}
                        {isExpanded && (
                          <div className={singleGroup ? 'mt-0.5' : 'ml-3 mt-0.5 border-l border-border pl-2'}>
                            <SidebarMenu>
                              {profiles.map((profile) => {
                                const schema = userSchemas?.[profile.item_domain];
                                const titleKey = schema ? findTitleField(schema) : null;
                                const title = titleKey
                                  ? String(profile.item_state[titleKey] ?? t('nav.profile_fallback'))
                                  : t('nav.profile_fallback');
                                const isActiveProfile = profile.item_id === activeProfileId;
                                const namedRole = namedContactRoleLabel(profile);

                                return (
                                  <SidebarMenuItem
                                    key={profile.item_id}
                                    className={[
                                      'flex items-center gap-1 rounded-md pr-1',
                                      isActiveProfile
                                        ? 'bg-primary/12 border-l-2 border-primary rounded-l-none hover:bg-primary/15'
                                        : 'hover:bg-sidebar-accent',
                                    ].join(' ')}
                                  >
                                    <SidebarMenuButton
                                      onClick={() => onActiveProfileChange?.(profile.item_id)}
                                      className={[
                                        'min-w-0 flex-1 bg-transparent hover:bg-transparent',
                                        isActiveProfile ? 'text-primary font-medium pl-2' : '',
                                      ].join(' ')}
                                    >
                                      <span className="flex min-w-0 flex-col">
                                        <span className="truncate" title={title}>{title}</span>
                                        {namedRole && (
                                          <span className="truncate text-[11px] font-normal text-muted-foreground">
                                            {t('nav.named_contact_role', 'You are the {{role}} on this', { role: namedRole })}
                                          </span>
                                        )}
                                      </span>
                                      {/* Lifecycle chip inside the pill, so it reads
                                          as part of the profile. */}
                                      {profile.lifecycle_status && (
                                        <span
                                          data-tour="profile-status"
                                          className={[
                                            'ml-auto shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-semibold leading-none capitalize',
                                            profile.lifecycle_status === 'live'
                                              ? 'bg-green-100 text-green-700 dark:bg-green-500/20 dark:text-green-300'
                                              : profile.lifecycle_status === 'paused'
                                                ? 'bg-amber-100 text-amber-800 dark:bg-amber-500/20 dark:text-amber-300'
                                                : 'bg-slate-200 text-slate-700 dark:bg-slate-500/25 dark:text-slate-300',
                                          ].join(' ')}
                                        >
                                          {t(
                                            `nav.status_${profile.lifecycle_status}`,
                                            profile.lifecycle_status === 'live'
                                              ? 'Active'
                                              : profile.lifecycle_status,
                                          )}
                                        </span>
                                      )}
                                      <ProfileVerificationIcon verification={profile.verification} />
                                    </SidebarMenuButton>
                                    {/* Per-profile actions, always visible. */}
                                    <ProfileRowActions
                                      profile={profile}
                                      pauseEnabled={
                                        networks?.find((n) => n.id === profile.item_network)?.pause_enabled !== false
                                      }
                                      onEdit={() => navigate(`/profile/${profile.item_id}/edit?network=${encodeURIComponent(profile.item_network)}`)}
                                      onChanged={() => onProfilesChanged?.()}
                                      consentWithdrawable={domainGatesOnConsent(
                                        networks?.find((n) => n.id === profile.item_network),
                                        profile.item_domain,
                                      )}
                                    />
                                  </SidebarMenuItem>
                                );
                              })}
                            </SidebarMenu>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </SidebarGroupContent>
        </SidebarGroup>
        <SidebarSeparator className="shrink-0" />
        <SidebarGroup className="shrink-0">
          <SidebarGroupLabel>{t('nav.actions_group')}</SidebarGroupLabel>
          <SidebarGroupContent>
            <SidebarMenu>
              <SidebarMenuItem>
                <SidebarMenuButton onClick={() => navigate('/my-actions')}>
                  <Activity className="h-4 w-4" />
                  <span>{t('nav.my_actions')}</span>
                  <PendingActionsBadge />
                </SidebarMenuButton>
              </SidebarMenuItem>
            </SidebarMenu>
          </SidebarGroupContent>
        </SidebarGroup>
        </nav>
      </SidebarContent>
      <SidebarBrandFooter />
    </ShadcnSidebar>
  );
}
