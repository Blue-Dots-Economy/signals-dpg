/**
 * Action-consent statements (in each network's `consent.json`) name the other
 * party with a `__COUNTERPARTY__` placeholder, substituted at render time
 * because a "connect" action can run in either direction. (`__SUPPORT_EMAIL__`,
 * by contrast, is resolved server-side at config load.)
 * Request popup: the counterparty is the target. Accept popup: the requester.
 */

export const CONSENT_COUNTERPARTY_PLACEHOLDER = '__COUNTERPARTY__';

/**
 * Noun for a counterparty: its domain id with underscores as spaces, lowercase
 * to read mid-sentence. Falls back to 'party' when no domain is known.
 */
export function formatCounterpartyNoun(
  domainId: string | null | undefined,
): string {
  if (!domainId) return 'party';
  return domainId.replaceAll('_', ' ');
}

/**
 * Substitutes `__COUNTERPARTY__` with `noun`. A statement without the
 * placeholder is returned unchanged.
 */
export function renderConsentStatementWithNoun(
  statement: string,
  noun: string,
): string {
  if (!statement) return statement;
  return statement.split(CONSENT_COUNTERPARTY_PLACEHOLDER).join(noun);
}

/** Substitutes `__COUNTERPARTY__` with the noun for one counterparty domain. */
export function renderConsentStatement(
  statement: string,
  counterpartyDomainId: string | null | undefined,
): string {
  return renderConsentStatementWithNoun(
    statement,
    formatCounterpartyNoun(counterpartyDomainId),
  );
}

/**
 * Counterparty noun for a bulk accept, whose selection can span several
 * requester domains: the distinct nouns joined with " / " ("seeker / provider"),
 * or the neutral fallback for an empty batch.
 */
export function formatBatchCounterpartyNoun(
  domainIds: ReadonlyArray<string | null | undefined>,
): string {
  const nouns = [
    ...new Set(domainIds.filter((d): d is string => Boolean(d))),
  ].map(formatCounterpartyNoun);
  return nouns.length > 0 ? nouns.join(' / ') : formatCounterpartyNoun(null);
}

export const CONSENT_EXCHANGE_PLACEHOLDER = '__EXCHANGE__';

/** The consent statements of one action type that apply between exchanges. */
export type ExchangeConsentStage = 'exchange_initiate' | 'exchange_accept';

interface StatementDoc {
  current_version: number;
  versions: ReadonlyArray<{ version: number; statement: string; title?: string; content?: string }>;
}

/** An exchange stage's current text: the tick-box statement, and the full notice when configured. */
export interface ExchangeConsentDoc {
  statement: string;
  version: number;
  /** Notice the user reads before ticking (markdown `content` under `title`). */
  notice?: { title: string; content: string };
}

/**
 * The current statement and version of an exchange stage (`exchange_initiate`
 * at perform on a copy, `exchange_accept` on a response to another exchange's
 * request), or null when the config has none. Read loosely: the stage is
 * optional per network.
 */
export function currentExchangeStatement(
  actionDocs: unknown,
  stage: ExchangeConsentStage,
): ExchangeConsentDoc | null {
  const doc = (actionDocs as Partial<Record<ExchangeConsentStage, StatementDoc>> | null | undefined)?.[stage];
  if (!doc) return null;
  const current = doc.versions.find((v) => v.version === doc.current_version);
  if (!current) return null;
  return {
    statement: current.statement,
    version: doc.current_version,
    ...(current.title && current.content ? { notice: { title: current.title, content: current.content } } : {}),
  };
}

/**
 * Fills both placeholders of an exchange statement: `__COUNTERPARTY__` with
 * the counterparty domain's noun and `__EXCHANGE__` with the other exchange.
 */
export function renderExchangeConsentStatement(
  statement: string,
  counterpartyDomainId: string | null | undefined,
  exchange: string,
): string {
  return renderConsentStatement(statement, counterpartyDomainId)
    .split(CONSENT_EXCHANGE_PLACEHOLDER)
    .join(exchange);
}
