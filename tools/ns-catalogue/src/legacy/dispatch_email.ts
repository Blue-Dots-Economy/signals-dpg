/**
 * Legacy copy of apps/api/src/notifications/email/dispatch_email.ts — the pure
 * `createEmailSender` only (the config-bound default sender is left out). The
 * golden test drives it with an injected `notify` spy to capture exactly what
 * Signals renders today.
 * Frozen snapshot of the pre-cutover Signals renderer, kept only for the
 * generator and the golden test.
 */
import { resolveBrandColor } from './brand';
import { getEmailCase } from './email_cases';
import type { EmailMessagesIndex } from './messages_index';
import { renderCtaShell, renderOtpBox, renderPlainShell, renderSiteLink } from './shells';
import { substituteHtml, substitutePlain } from './substitute';

/**
 * The single email send path: copy lookup, token substitution (the escaping
 * boundary), HTML shell, then notification-service. Critical cases rethrow so
 * the caller can surface the failure; best-effort cases log and never throw,
 * so an email failure never blocks the triggering action.
 */
/** A file to attach. Base64 because it travels to notification-service as JSON. */
export interface EmailAttachment {
  filename: string;
  contentType: string;
  /** Base64, no `data:` prefix. */
  data: string;
}

export interface EmailNotifyRequest {
  channel: 'email';
  template_id: 'basic_email';
  to: string;
  priority: 'realtime' | 'other';
  dedupe_id?: string;
  variables: {
    fromName: string;
    fromEmail: string;
    replyTo: string;
    subject: string;
    html: string;
    cc?: string;
    attachments?: EmailAttachment[];
  };
}

export interface DispatchEmailArgs {
  caseId: string;
  to: string;
  /** From-name shown to the recipient (brand, "<X> Support", "Welcome to <X>", …). */
  fromName: string;
  variables?: Record<string, string>;
  dedupeId?: string;
  replyTo?: string;
  cc?: string;
  /** Kept out of `variables` so attachments never pass through token substitution. */
  attachments?: EmailAttachment[];
  /** cta-shell cases only: */
  ctaUrl?: string;
  network?: string;
  /** Brand id for the brand copy layer. No caller sets it yet. */
  brand?: string;
  /** Per-call log override (route handlers pass request.log-backed fns). */
  log?: (message: string, meta?: Record<string, unknown>) => void;
}

export interface EmailSender {
  dispatchEmail(args: DispatchEmailArgs): Promise<{ ok: boolean }>;
}

export interface EmailSenderDeps {
  notify: (req: EmailNotifyRequest) => Promise<unknown>;
  getMessages: () => Promise<EmailMessagesIndex>;
  fromEmail: string;
  defaultReplyTo: string;
  /**
   * Copy network for sends that pass no `args.network` (guardian OTP, welcome,
   * support): the instance's single served network, or `null` on a
   * multi-network instance (base copy). `args.network` wins when present.
   */
  defaultNetwork: string | null;
  /**
   * "Team <name>" sign-off in the cta shell: the operating org (INSTANCE_NAME),
   * not the network display name. Falls back to `args.fromName`.
   */
  teamName?: string;
  log: (message: string, meta?: Record<string, unknown>) => void;
}

/** Collapse CR/LF/tabs so a substituted subject can't inject email headers. */
export function oneLine(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

export function createEmailSender(deps: EmailSenderDeps): EmailSender {
  async function send(args: DispatchEmailArgs): Promise<void> {
    const def = getEmailCase(args.caseId);
    const messages = (await deps.getMessages()).forContext(
      args.network ?? deps.defaultNetwork,
      args.brand,
    );

    const vars: Record<string, string> = { ...args.variables };
    // The styled OTP box is code-built from the plain `otp` when the caller omits it.
    if (def.tokens.otpBox === 'html' && vars.otp !== undefined && vars.otpBox === undefined) {
      vars.otpBox = renderOtpBox(vars.otp);
    }
    // The platform link is always resolved (plain text when there is no URL) so
    // copy never renders a dead anchor or a literal {{token}}.
    if (def.tokens.siteLink === 'html' && vars.siteLink === undefined) {
      vars.siteLink = renderSiteLink(vars.siteUrl);
    }

    const subject = oneLine(
      substitutePlain(messages.get(def.keys.subject), vars, def.tokens),
    );
    const bodyHtml = substituteHtml(messages.get(def.keys.body), vars, def.tokens);

    const html =
      def.shell === 'cta'
        ? renderCtaShell({
            introHtml: bodyHtml,
            ctaUrl: args.ctaUrl ?? '',
            ctaLabel: substitutePlain(
              messages.get(def.keys.cta as string),
              vars,
              def.tokens,
            ),
            ctaColor: resolveBrandColor(args.network),
            brandName: deps.teamName ?? args.fromName,
          })
        : renderPlainShell(bodyHtml);

    await deps.notify({
      channel: 'email',
      template_id: 'basic_email',
      to: args.to,
      priority: def.priority,
      ...(args.dedupeId ? { dedupe_id: args.dedupeId } : {}),
      variables: {
        fromName: args.fromName,
        fromEmail: deps.fromEmail,
        replyTo: args.replyTo ?? deps.defaultReplyTo,
        subject,
        html,
        ...(args.cc ? { cc: args.cc } : {}),
        ...(args.attachments?.length ? { attachments: args.attachments } : {}),
      },
    });
  }

  return {
    async dispatchEmail(args: DispatchEmailArgs): Promise<{ ok: boolean }> {
      const log = args.log ?? deps.log;
      try {
        await send(args);
        return { ok: true };
      } catch (err) {
        if (getEmailCase(args.caseId).criticality === 'critical') throw err;
        log('email dispatch failed', { err, caseId: args.caseId });
        return { ok: false };
      }
    },
  };
}
