import { type FieldTemplateProps, getTemplate, getUiOptions, helpId } from '@rjsf/utils';
import { useTranslation } from 'react-i18next';
import { Check, CircleAlert } from 'lucide-react';
import { compareCodeUnits } from '@dpg/schemas/compare_code_units';

import { cn } from '@/lib/utils';

/**
 * `@rjsf/shadcn`'s FieldTemplate with one change: the required asterisk is
 * always red, not only on a validation error.
 */
export default function CustomFieldTemplate({
  id,
  children,
  displayLabel,
  rawErrors = [],
  errors,
  help,
  rawHelp,
  description,
  rawDescription,
  classNames,
  style,
  disabled,
  label,
  hidden,
  onKeyRename,
  onKeyRenameBlur,
  onRemoveProperty,
  readonly,
  required,
  schema,
  uiSchema,
  registry,
  formData,
}: FieldTemplateProps) {
  const { t } = useTranslation();
  const uiOptions = getUiOptions(uiSchema);
  const verification = readVerificationContext(registry.formContext, id, formData);
  const WrapIfAdditionalTemplate = getTemplate<'WrapIfAdditionalTemplate'>(
    'WrapIfAdditionalTemplate',
    registry,
    uiOptions,
  );
  if (hidden) {
    return <div className="hidden">{children}</div>;
  }
  const isCheckbox = uiOptions.widget === 'checkbox';
  // Several networks repeat the placeholder as the description; the box already shows it.
  const repeatsPlaceholder =
    typeof uiOptions.placeholder === 'string' &&
    typeof rawDescription === 'string' &&
    rawDescription.trim() === uiOptions.placeholder.trim();
  // A dropdown's description only says what to pick; once something is picked it adds nothing.
  const answeredChoice = isChoiceField(schema) && hasValue(formData);
  return (
    <WrapIfAdditionalTemplate
      classNames={classNames}
      style={style}
      disabled={disabled}
      id={id}
      label={label}
      displayLabel={displayLabel}
      onKeyRename={onKeyRename}
      onKeyRenameBlur={onKeyRenameBlur}
      onRemoveProperty={onRemoveProperty}
      rawDescription={rawDescription}
      readonly={readonly}
      required={required}
      schema={schema}
      uiSchema={uiSchema}
      registry={registry}
    >
      <div className="flex flex-col gap-2">
        {displayLabel && !isCheckbox && (
          <label
            className={cn(
              'text-sm font-medium leading-none peer-disabled:cursor-not-allowed peer-disabled:opacity-70',
              { ' text-destructive': rawErrors.length > 0 },
            )}
            htmlFor={id}
          >
            {label}
            {required ? (
              <>
                <span aria-hidden="true" className="ml-0.5 text-destructive">
                  *
                </span>
                <span className="sr-only"> (required)</span>
              </>
            ) : null}
            {verification?.requiredForVerification && (
              <span className="ml-2 rounded-full bg-muted px-1.5 py-0.5 text-[10px] font-semibold text-muted-foreground">
                {t('verification.required_label')}
              </span>
            )}
            {verification?.verified && !verification.changed && (
              <span className="ml-2 inline-flex items-center gap-0.5 text-[11px] font-semibold text-green-700">
                <Check className="size-3.5" aria-hidden="true" />
                {t('verification.status_verified')}
              </span>
            )}
          </label>
        )}
        {children}
        {verification?.awaitingRecheck && (
          <p id={rawHelp ? undefined : helpId(id)} className="text-xs text-primary">{t('verification.recheck_note')}</p>
        )}
        {verification?.verified && verification.changed && !(verification.requiredForVerification && verification.profilePending) && (
          <output
            className="flex gap-2 rounded-md bg-amber-50 px-3 py-1.5 text-xs font-medium text-amber-900 shadow-sm ring-1 ring-amber-300"
          >
            <CircleAlert className="mt-px size-3.5 shrink-0" aria-hidden="true" />
            <span>
              {t(verification.requiredForVerification ? 'verification.edit_warning_required' : 'verification.edit_warning_optional')}
            </span>
          </output>
        )}
        {displayLabel && rawDescription && !isCheckbox && !repeatsPlaceholder && !answeredChoice && (
          <span
            className={cn('text-xs font-medium text-muted-foreground', {
              ' text-destructive': rawErrors.length > 0,
            })}
          >
            {description}
          </span>
        )}
        {errors}
        {help}
      </div>
    </WrapIfAdditionalTemplate>
  );
}

/** What the profile form passes in `formContext.verification` for the participant's own profile. */
export interface VerificationFormContext {
  requiredFields: string[];
  /** Verified fields and the values they had when the form opened. */
  verifiedValues: Record<string, unknown>;
  /** Ticked, then edited: waiting for the coordinator to check again. */
  pendingRecheck: string[];
  /** The profile already shows Pending verification. */
  profilePending: boolean;
}

function readVerificationContext(formContext: unknown, id: string, value: unknown) {
  if (typeof formContext !== 'object' || formContext === null || !('verification' in formContext)) return null;
  const ctx = formContext.verification;
  if (typeof ctx !== 'object' || ctx === null || !('requiredFields' in ctx) || !('verifiedValues' in ctx)) return null;
  const { requiredFields, verifiedValues } = ctx;
  if (!Array.isArray(requiredFields) || typeof verifiedValues !== 'object' || verifiedValues === null) return null;
  const pendingRecheck: unknown = 'pendingRecheck' in ctx ? ctx.pendingRecheck : [];
  const profilePending = 'profilePending' in ctx && ctx.profilePending === true;
  const field = id.startsWith('root_') ? id.slice('root_'.length) : '';
  if (!field) return null;
  const verified = field in verifiedValues;
  const original: unknown = verified ? Object.entries(verifiedValues).find(([k]) => k === field)?.[1] : undefined;
  return {
    requiredForVerification: requiredFields.includes(field),
    awaitingRecheck: Array.isArray(pendingRecheck) && pendingRecheck.includes(field),
    verified,
    changed: verified && comparable(original) !== comparable(value),
    profilePending,
  };
}

/** A value in the shape the server hashes (trimmed, case-folded text; sorted lists and keys), so a no-op edit isn't flagged. */
function comparable(value: unknown): string {
  const norm = (v: unknown): unknown => {
    if (typeof v === 'string') return v.trim().replace(/\s+/g, ' ').toLowerCase();
    if (Array.isArray(v)) return v.map(norm).map((x) => JSON.stringify(x)).sort(compareCodeUnits);
    if (typeof v === 'object' && v !== null) return Object.fromEntries(Object.entries(v).sort(([a], [b]) => compareCodeUnits(a, b)).map(([k, x]) => [k, norm(x)]));
    return v ?? null;
  };
  const n = norm(value);
  return JSON.stringify(n === '' || (Array.isArray(n) && n.length === 0) ? null : n);
}

/** A single or multi-select dropdown: a string `enum`, or an array of `enum` items. */
function isChoiceField(schema: unknown): boolean {
  if (typeof schema !== 'object' || schema === null) return false;
  if (Array.isArray(Reflect.get(schema, 'enum'))) return true;
  const items: unknown = Reflect.get(schema, 'items');
  return typeof items === 'object' && items !== null && Array.isArray(Reflect.get(items, 'enum'));
}

function hasValue(value: unknown): boolean {
  if (Array.isArray(value)) return value.length > 0;
  return value !== undefined && value !== null && value !== '';
}
