import type React from 'react';
import type { BrowseSort } from '@/lib/browse-discover';
import type { RJSFSchema } from '@rjsf/utils';
import type { DotActionSchema, DotCardConfig } from '@/engine/types';
import { DomainCard } from './domain-card';
import { MatchScoreCard } from '@/components/match-score';
import { EmptyState } from '@/components/empty-state';
import { isOtherExchangeItem, type Item } from '@/lib/item-api';
import { shouldRenderMatchScoreCard } from '@/lib/match-score-config';
import { SelectableCard } from '@/components/selection/selectable-card';
import { useEqualRowHeights } from '@/hooks/use-equal-row-heights';

interface CardGridProps {
  schema: RJSFSchema;
  schemaName?: string;
  schemaDescription?: string;
  cardConfig?: DotCardConfig | null;
  items: Array<{ id: string; data: Record<string, unknown> }>;
  fullItems?: Item[];
  actions?: DotActionSchema[];
  onAction?: (itemId: string, type: string, schema: DotActionSchema) => void;
  onItemClick?: (itemId: string) => void;
  loading?: boolean;
  emptyMessage?: string;
  emptyState?: React.ReactNode;
  // Match score props
  localItem?: Item | null;
  networkId?: string;
  selectedDomain?: string | null;
  /**
   * Item ids the active profile has an open action with, in either
   * direction. Their CTA is disabled: one open action per pair.
   */
  openActionItemIds?: Set<string>;
  openActionReason?: string;
  /** The sort the server applied, so each card's pill shows what ordered it. */
  sortApplied?: BrowseSort;
  relevanceBasis?: 'profile' | 'search' | null;
  /**
   * The instance allows actions on other exchanges' records: copies then show
   * the configured actions. Match score, Share and bulk select stay hidden.
   */
  exchangeActionsEnabled?: boolean;
  /** Selection mode passthrough (browse bulk connect). */
  selection?: {
    selectMode: boolean;
    isSelected: (id: string) => boolean;
    canSelect: (groupKey?: string) => boolean;
    toggle: (id: string, groupKey?: string) => void;
  };
}

export function CardGrid({
  schema,
  schemaName,
  schemaDescription,
  cardConfig,
  items,
  fullItems = [],
  actions = [],
  onAction,
  onItemClick,
  loading = false,
  emptyMessage = 'No items found',
  emptyState,
  localItem,
  networkId = '',
  selectedDomain,
  openActionItemIds,
  openActionReason,
  selection,
  sortApplied,
  relevanceBasis,
  exchangeActionsEnabled = false,
}: Readonly<CardGridProps>) {
  const gridRef = useEqualRowHeights<HTMLDivElement>();

  if (loading) {
    return (
      <div className="grid grid-cols-1 items-start gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {Array.from({ length: 3 }).map((_, i) => (
          <DomainCard
            key={i}
            schema={schema}
            data={{}}
            loading
          />
        ))}
      </div>
    );
  }

  if (items.length === 0) {
    return emptyState ? <>{emptyState}</> : <EmptyState message={emptyMessage} />;
  }

  return (
    <div ref={gridRef} data-tour="card-grid" className="grid grid-cols-1 items-start gap-4 sm:grid-cols-2 lg:grid-cols-3">
      {items.map((item) => {
        const fullItem = fullItems.find((i) => i.item_id === item.id);

        const networkItem = fullItem || {
          item_id: item.id,
          item_network: networkId,
          item_domain: selectedDomain || '',
          item_type: 'profile',
          item_instance_url: null,
          item_schema_url: null,
          item_state: item.data,
          item_locations: [],
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        };

        const actionsDisabled = openActionItemIds?.has(item.id) ?? false;

        // Another exchange's record: shown with where it comes from. Actions
        // only when the instance allows them (`exchangeActionsEnabled`);
        // never a match score (signals-search scores only records it indexed
        // itself), Share or bulk select.
        const fromOtherExchange = isOtherExchangeItem(fullItem, networkId);

        const cardElement = fromOtherExchange ? (
          <DomainCard
            schema={schema}
            schemaName={schemaName}
            schemaDescription={schemaDescription}
            cardConfig={cardConfig}
            data={item.data}
            actions={exchangeActionsEnabled ? actions : undefined}
            selectionMode={selection?.selectMode ?? false}
            onAction={
              exchangeActionsEnabled ? (type, actionSchema) => onAction?.(item.id, type, actionSchema) : undefined
            }
            onClick={() => onItemClick?.(item.id)}
            shareItem={null}
            actionsDisabled={actionsDisabled}
            actionsDisabledReason={openActionReason}
            networkItem={networkItem}
            localItem={localItem ?? null}
            sortApplied={sortApplied}
            relevanceBasis={relevanceBasis}
            originExchangeName={fullItem?.item_network}
          />
        ) :
          shouldRenderMatchScoreCard(localItem, networkItem) ? (
            <MatchScoreCard
              schema={schema}
              schemaName={schemaName}
              schemaDescription={schemaDescription}
              cardConfig={cardConfig}
              data={item.data}
              actions={actions}
              selectionMode={selection?.selectMode ?? false}
              onAction={(type, actionSchema) => onAction?.(item.id, type, actionSchema)}
              onClick={() => onItemClick?.(item.id)}
              localItem={localItem ?? null}
              networkItem={networkItem}
              actionsDisabled={actionsDisabled}
              actionsDisabledReason={openActionReason}
              sortApplied={sortApplied}
              relevanceBasis={relevanceBasis}
            />
          ) : (
            <DomainCard
              schema={schema}
              schemaName={schemaName}
              schemaDescription={schemaDescription}
              cardConfig={cardConfig}
              data={item.data}
              actions={actions}
              selectionMode={selection?.selectMode ?? false}
              onAction={(type, actionSchema) => onAction?.(item.id, type, actionSchema)}
              onClick={() => onItemClick?.(item.id)}
              shareItem={networkItem}
              actionsDisabled={actionsDisabled}
              actionsDisabledReason={openActionReason}
              // Viewers without a profile still get the sort, so a distance or
              // age can render.
              networkItem={networkItem}
              localItem={localItem ?? null}
              sortApplied={sortApplied}
              relevanceBasis={relevanceBasis}
            />
          );

        return (
          <SelectableCard
            key={item.id}
            id={item.id}
            selectMode={selection?.selectMode ?? false}
            selected={selection?.isSelected(item.id) ?? false}
            // Not selectable when an action is already open for the pair, like
            // the CTA.
            selectable={
              (selection?.canSelect(selectedDomain ?? '') ?? true) && !actionsDisabled && !fromOtherExchange
            }
            onToggle={(id) => selection?.toggle(id, selectedDomain ?? '')}
          >
            {cardElement}
          </SelectableCard>
        );
      })}
    </div>
  );
}
