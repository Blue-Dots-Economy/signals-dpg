import * as React from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { Loader2, Plus } from 'lucide-react';
import { PageShell } from '@/components/layout/page-shell';
import { Button } from '@/components/ui/button';
import { resolveCardFields } from '@/components/cards/resolve-card-fields';
import { useNetworkConfigs, useResolvedNetwork } from '@/hooks/use-network-config';
import { useMyItems } from '@/hooks/use-my-items';
import { getServedScope } from '@/lib/served-binding';
import { getRuntimeEnv } from '@/lib/runtime-env';
import type { DotNetworkSchema } from '@/engine/types';
import type { Item } from '@/lib/item-api';

/** The served network, else the configured one, else the first listed. */
function useChildNetwork(): DotNetworkSchema | null {
  const servedNetwork = React.useMemo(() => getServedScope()?.network ?? null, []);
  const configured = (getRuntimeEnv('VITE_NETWORK_ID') ?? '').split(',').map((n) => n.trim()).find(Boolean) ?? null;
  const { data: networks } = useNetworkConfigs();
  const id = servedNetwork ?? configured ?? networks?.[0]?.id ?? null;
  const { data } = useResolvedNetwork(id);
  return data ?? null;
}

function ProfileRow({ item, network }: Readonly<{ item: Item; network: DotNetworkSchema }>) {
  const { t } = useTranslation();
  const domain = network.domains?.find((d) => d.id === item.item_domain);
  const schema = domain?.item_schemas?.[item.item_type] ?? null;
  const { title } = resolveCardFields(schema, item.item_state, domain?.card);
  return (
    <li className="flex items-center justify-between gap-3 rounded-xl border border-border px-4 py-3">
      <span className="min-w-0">
        <span className="block truncate font-semibold text-foreground">{title}</span>
        <span className="block text-sm text-muted-foreground">
          {item.lifecycle_status === 'draft'
            ? t(
                'child_home.draft',
                'Draft. A parent or guardian confirms it before it is shown. Ask them to sign in as themselves to do this.',
              )
            : item.lifecycle_status}
        </span>
      </span>
      <Button asChild variant="outline" size="sm">
        <Link to={`/profile/${encodeURIComponent(item.item_id)}/edit`} aria-label={t('child_home.edit_named', { defaultValue: 'Edit {{title}}', title })}>
          {t('child_home.edit', 'Edit')}
        </Link>
      </Button>
    </li>
  );
}

/**
 * Home for a child signed in as themselves on a parent or guardian's account
 * (#1111). Only the `/items` and `/actions` routes are open to that session,
 * so there is no browse, map or account settings here: the child's own
 * profiles, a way to create one, and their connections.
 */
export function ChildHome() {
  const { t } = useTranslation();
  const network = useChildNetwork();
  const { data: items, isLoading, isError, refetch } = useMyItems(network);

  return (
    <PageShell variant="form" title={t('child_home.title', 'Your profiles')} hideBrowse>
      <div className="mx-auto w-full max-w-2xl space-y-4 p-4">
        <p className="text-sm text-muted-foreground">
          {t(
            'child_home.sub',
            'Your parent or guardian approves each change with a code, and also when your private details are shown.',
          )}
        </p>
        {isLoading && <Loader2 className="size-5 animate-spin text-muted-foreground" />}
        {isError && (
          <div className="space-y-2" role="status">
            <p className="text-sm text-muted-foreground">
              {t('child_home.load_error', 'Your profiles could not be loaded. Please try again.')}
            </p>
            <Button type="button" variant="outline" onClick={() => void refetch()}>
              {t('child_home.retry', 'Try again')}
            </Button>
          </div>
        )}
        {network && items.length > 0 && (
          <ul className="space-y-3">
            {items.map((item) => (
              <ProfileRow key={item.item_id} item={item} network={network} />
            ))}
          </ul>
        )}
        <div className="flex flex-wrap gap-3">
          <Button asChild>
            <Link to="/profile/new">
              <Plus className="size-4" />
              {t('child_home.create', 'Create a profile')}
            </Link>
          </Button>
          <Button asChild variant="outline">
            <Link to="/my-actions">{t('child_home.connections', 'Your connections')}</Link>
          </Button>
        </div>
      </div>
    </PageShell>
  );
}
