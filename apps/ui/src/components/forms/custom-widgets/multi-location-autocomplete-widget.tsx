import * as React from 'react';
import { useTranslation } from 'react-i18next';
import { ariaDescribedByIds, type WidgetProps } from '@rjsf/utils';
import { Input } from '@/components/ui/input';
import { cn } from '@/lib/utils';
import { useSuggestionKeyboard } from './use-suggestion-keyboard';
import { getGeoProvider } from '@/lib/geo/provider';
import { getActiveProvider } from '@/engine/map/map-registry';
import { pickPoint } from '@/lib/geo/pick-point';
import { GeoConfigError } from '@/lib/geo/geo-config-error';
import type { GeoSuggestion } from '@/lib/geo/types';

interface LocationFormContext {
  onLocationsResolved?: (
    coords: Array<{ lat: number; lng: number; label?: string }>,
  ) => void;
}

interface LocationRow {
  id: string;
  name: string;
  coord: { lat: number; lng: number; label?: string } | null;
  /** The pick failed because place search is misconfigured. */
  configError?: boolean;
}

interface RowSearchState {
  suggestions: GeoSuggestion[];
  open: boolean;
}

// Per-row timers and abort controller, by row index, kept out of state.
interface RowRefs {
  debounce: number | undefined;
  abort: AbortController | null;
  blur: number | undefined;
}

let __rowId = 0;
function nextRowId(): string {
  return `r${__rowId++}`;
}

function makeRow(name = ''): LocationRow {
  return { id: nextRowId(), name, coord: null };
}

function rowsFromValue(value: string[]): LocationRow[] {
  if (value.length === 0) return [makeRow()];
  return value.map((name) => makeRow(name));
}

function rowNames(rows: LocationRow[]): string[] {
  return rows.map((r) => r.name);
}

interface RowComboboxProps {
  id: string;
  value: string;
  disabled: boolean;
  hasError: boolean;
  describedById: string;
  suggestions: GeoSuggestion[];
  open: boolean;
  onInput: (next: string) => void;
  onOpenChange: (open: boolean) => void;
  onBlurClose: () => void;
  onChoose: (suggestion: GeoSuggestion) => void;
}

/**
 * One city row's input and suggestion list. A component because
 * `useSuggestionKeyboard` cannot be called inside `rows.map()`.
 */
function RowCombobox({
  id,
  value,
  disabled,
  hasError,
  describedById,
  suggestions,
  open,
  onInput,
  onOpenChange,
  onBlurClose,
  onChoose,
}: Readonly<RowComboboxProps>) {
  const { t } = useTranslation();
  const Attribution = React.useMemo(() => getActiveProvider().Attribution, []);
  const { activeIndex, setActiveIndex, optionId, activeDescendantId, listboxId, onKeyDown } =
    useSuggestionKeyboard({
      items: suggestions,
      open,
      onOpen: () => onOpenChange(true),
      onClose: () => onOpenChange(false),
      onSelect: (index) => {
        const suggestion = suggestions[index];
        if (suggestion) onChoose(suggestion);
      },
      idPrefix: id,
    });

  return (
    <div className="relative flex-1">
      <Input
        id={id}
        value={value}
        disabled={disabled}
        autoComplete="off"
        placeholder={t('form.search_city_placeholder')}
        role="combobox"
        aria-expanded={open && suggestions.length > 0}
        aria-controls={listboxId}
        aria-autocomplete="list"
        aria-activedescendant={activeDescendantId}
        aria-describedby={describedById}
        {...(hasError ? { 'aria-invalid': true } : {})}
        className={cn(hasError && 'border-destructive')}
        onChange={(e) => onInput(e.target.value)}
        onKeyDown={onKeyDown}
        onFocus={() => onOpenChange(suggestions.length > 0)}
        onBlur={onBlurClose}
      />
      {open && suggestions.length > 0 && (
        <div className="absolute z-50 mt-1 w-full rounded-md border bg-popover shadow-md">
          <ul id={listboxId} role="listbox">
            {suggestions.map((s, si) => (
              // `role="option"` on the item; see LocationAutocompleteWidget.
              <li
                key={`${s.lat},${s.lng},${si}`}
                id={optionId(si)}
                role="option"
                aria-selected={si === activeIndex}
                className={cn(
                  'cursor-pointer px-3 py-2 text-sm',
                  si === activeIndex ? 'bg-accent' : 'hover:bg-accent',
                )}
                // onMouseDown so selection runs before the input's blur.
                onMouseDown={(e) => {
                  e.preventDefault();
                  onChoose(s);
                }}
                onMouseEnter={() => setActiveIndex(si)}
              >
                {s.label}
              </li>
            ))}
          </ul>
          <Attribution />
        </div>
      )}
    </div>
  );
}

export function MultiLocationAutocompleteWidget({
  id,
  value,
  disabled,
  readonly,
  onChange,
  onBlur,
  schema,
  rawErrors,
  registry,
  options,
}: WidgetProps) {
  const { t } = useTranslation();
  // RJSF v6 exposes formContext only on the registry.
  const ctx = (registry?.formContext ?? {}) as LocationFormContext;
  const isPrimary = (options as { isPrimaryLocation?: boolean } | undefined)?.isPrimaryLocation === true;

  // RJSF passes `undefined` on a fresh form.
  const incoming = React.useMemo<string[]>(() => {
    if (Array.isArray(value)) {
      return (value as unknown[]).filter((v): v is string => typeof v === 'string');
    }
    return [];
  }, [value]);

  const maxItems: number | undefined =
    typeof schema.maxItems === 'number' ? schema.maxItems : undefined;

  const [rows, setRows] = React.useState<LocationRow[]>(() => rowsFromValue(incoming));
  // Latest rows for a point that arrives after the pick.
  const rowsRef = React.useRef(rows);
  React.useEffect(() => {
    rowsRef.current = rows;
  }, [rows]);

  // Per-row suggestions and open flag, kept the same length as `rows`.
  const [searches, setSearches] = React.useState<RowSearchState[]>(() =>
    rows.map(() => ({ suggestions: [], open: false })),
  );

  const refsArray = React.useRef<RowRefs[]>([]);

  const provider = React.useMemo(() => getGeoProvider(), []);

  function ensureRefs(count: number) {
    while (refsArray.current.length < count) {
      refsArray.current.push({ debounce: undefined, abort: null, blur: undefined });
    }
  }
  ensureRefs(rows.length);

  // Resync rows when RJSF pushes a different list (prefill, reset), but not
  // when it matches, so an in-progress edit is not clobbered.
  React.useEffect(() => {
    setRows((prev) => {
      const prevNames = rowNames(prev).filter(Boolean);
      const nextNames = incoming.filter(Boolean);

      if (
        prevNames.length === nextNames.length &&
        prevNames.every((n, i) => n === nextNames[i])
      ) {
        return prev;
      }

      return rowsFromValue(incoming);
    });
  }, [incoming]);

  React.useEffect(() => {
    ensureRefs(rows.length);
    setSearches((prev) => {
      if (prev.length === rows.length) return prev;
      if (prev.length < rows.length) {
        return [...prev, ...Array.from({ length: rows.length - prev.length }, () => ({ suggestions: [], open: false }))];
      }
      // Shrank: cancel work for the removed rows.
      for (let i = rows.length; i < prev.length; i++) {
        const r = refsArray.current[i];
        if (r) {
          window.clearTimeout(r.debounce);
          window.clearTimeout(r.blur);
          r.abort?.abort();
        }
      }
      return prev.slice(0, rows.length);
    });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows.length]);

  React.useEffect(
    () => () => {
      for (const r of refsArray.current) {
        window.clearTimeout(r.debounce);
        window.clearTimeout(r.blur);
        r.abort?.abort();
      }
    },
    [],
  );

  function emitChanges(nextRows: LocationRow[]) {
    onChange(nextRows.map((r) => r.name).filter(Boolean));
    const coords = nextRows
      .filter((r) => r.coord !== null)
      .map((r) => r.coord as { lat: number; lng: number; label?: string });
    if (isPrimary) ctx.onLocationsResolved?.(coords);
  }

  function updateRow(index: number, patch: Partial<LocationRow>) {
    const next = rows.map((r, i) => (i === index ? { ...r, ...patch } : r));
    rowsRef.current = next;
    setRows(next);
    emitChanges(next);
  }

  function updateSearch(index: number, patch: Partial<RowSearchState>) {
    setSearches((prev) =>
      prev.map((s, i) => (i === index ? { ...s, ...patch } : s)),
    );
  }

  function runSearch(index: number, query: string) {
    const ref = refsArray.current[index];
    if (!ref) return;

    window.clearTimeout(ref.debounce);
    ref.abort?.abort();

    const q = query.trim();
    if (q.length < 3) {
      updateSearch(index, { suggestions: [], open: false });
      return;
    }

    ref.debounce = window.setTimeout(() => {
      const controller = new AbortController();
      ref.abort = controller;
      void provider.suggest(q, controller.signal).then((results) => {
        if (controller.signal.aborted) return;
        updateSearch(index, { suggestions: results, open: results.length > 0 });
      });
    }, 300);
  }

  function handleInput(index: number, next: string) {
    // Typed text is unresolved, so clear the coord.
    updateRow(index, { name: next, coord: null, configError: false });
    runSearch(index, next);
  }

  function choose(index: number, s: GeoSuggestion) {
    const ref = refsArray.current[index];
    if (ref) {
      window.clearTimeout(ref.debounce);
      ref.abort?.abort();
    }
    const rowId = rows[index]?.id;
    updateRow(index, { name: s.label, coord: null, configError: false });
    updateSearch(index, { suggestions: [], open: false });

    let configError = false;
    void pickPoint(provider, s)
      .catch((err: unknown) => {
        console.error('Place lookup failed; keeping the pick without a point:', err);
        configError = err instanceof GeoConfigError;
        return null;
      })
      .then((point) => {
        if (!point && !configError) return;
        // Skip if the row was removed or edited while the point was on its way.
        const current = rowsRef.current;
        const at = current.findIndex((r) => r.id === rowId);
        if (at < 0 || current[at].name !== s.label) return;
        const next = current.map((r, i) =>
          i === at ? { ...r, coord: point ? { ...point, label: s.label } : null, configError } : r,
        );
        rowsRef.current = next;
        setRows(next);
        emitChanges(next);
      });
  }

  function addRow() {
    if (maxItems !== undefined && rows.length >= maxItems) return;
    const next = [...rows, makeRow()];
    setRows(next);
    emitChanges(next);
  }

  function removeRow(index: number) {
    const ref = refsArray.current[index];
    if (ref) {
      window.clearTimeout(ref.debounce);
      window.clearTimeout(ref.blur);
      ref.abort?.abort();
    }
    refsArray.current.splice(index, 1);

    const next = rows.filter((_, i) => i !== index);
    setRows(next);
    emitChanges(next);
    setSearches((prev) => prev.filter((_, i) => i !== index));
  }

  const isDisabled = disabled === true || readonly === true;
  const atMax = maxItems !== undefined && rows.length >= maxItems;

  return (
    <div className="space-y-3">
      {rows.map((row, index) => {
        const search = searches[index] ?? { suggestions: [], open: false };
        return (
          <div key={row.id} className="relative flex items-start gap-2">
            <RowCombobox
              id={`${id}_${index}`}
              value={row.name}
              disabled={isDisabled}
              hasError={Boolean(rawErrors && rawErrors.length > 0)}
              describedById={ariaDescribedByIds(id)}
              suggestions={search.suggestions}
              open={search.open}
              onInput={(next) => handleInput(index, next)}
              onOpenChange={(next) => updateSearch(index, { open: next })}
              onBlurClose={() => {
                const ref = refsArray.current[index];
                if (ref) {
                  ref.blur = window.setTimeout(() => {
                    updateSearch(index, { open: false });
                    onBlur(id, value);
                  }, 150);
                }
              }}
              onChoose={(s) => choose(index, s)}
            />
            {/* Always shown so every row can be cleared */}
            <button
              type="button"
              aria-label={`Remove city ${row.name || index + 1}`}
              disabled={isDisabled}
              className="mt-2 text-muted-foreground hover:text-destructive disabled:opacity-50"
              onClick={() => removeRow(index)}
            >
              ×
            </button>
          </div>
        );
      })}

      {rows.some((r) => r.configError) && (
        <p className="text-sm text-destructive">{t('location.config_error')}</p>
      )}

      <button
        type="button"
        disabled={isDisabled || atMax}
        className="text-sm text-primary underline-offset-2 hover:underline disabled:cursor-not-allowed disabled:opacity-50"
        onClick={addRow}
      >
        + Add city
      </button>
    </div>
  );
}
