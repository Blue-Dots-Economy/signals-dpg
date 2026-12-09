import jsigs from 'jsonld-signatures';
import { Ed25519Signature2020, suiteContext } from '@digitalbazaar/ed25519-signature-2020';
import z from '@dpg/schemas';

const DID_DOC_TIMEOUT_MS = 5_000;
const DID_DOC_CACHE_MS = 10 * 60_000;

export type SignatureCheck =
  | { ok: true }
  | { ok: false; error: 'UNTRUSTED_ISSUER' | 'UNKNOWN_ISSUER' | 'ISSUER_UNREACHABLE' | 'INVALID_SIGNATURE'; message: string };

const DidDocumentSchema = z
  .object({
    id: z.string(),
    verificationMethod: z.array(z.object({ id: z.string() }).loose()),
  })
  .loose();

const didDocCache = new Map<string, { doc: z.infer<typeof DidDocumentSchema>; at: number }>();

/** The DID every organisation gets on this deployment's Sunbird RC host: `did:web:<host>:<org id>`. */
export function expectedDid(didHost: string, organisationId: string): string {
  return `did:web:${didHost.replace(':', '%3A')}:${organisationId}`;
}

class IssuerFetchError extends Error {
  constructor(readonly kind: 'UNKNOWN_ISSUER' | 'ISSUER_UNREACHABLE', message: string) {
    super(message);
  }
}

function withoutTrailingSlashes(url: string): string {
  let end = url.length;
  while (end > 0 && url[end - 1] === '/') end -= 1;
  return url.slice(0, end);
}

async function fetchDidDocument(did: string, organisationId: string, fetchBaseUrl: string) {
  const cached = didDocCache.get(did);
  if (cached && Date.now() - cached.at < DID_DOC_CACHE_MS) return cached.doc;
  let res: Response;
  try {
    res = await fetch(`${withoutTrailingSlashes(fetchBaseUrl)}/${encodeURIComponent(organisationId)}/did.json`, {
      signal: AbortSignal.timeout(DID_DOC_TIMEOUT_MS),
    });
  } catch {
    throw new IssuerFetchError('ISSUER_UNREACHABLE', 'did.json could not be fetched');
  }
  if (res.status === 404) throw new IssuerFetchError('UNKNOWN_ISSUER', 'the issuer DID does not exist');
  if (!res.ok) throw new IssuerFetchError('ISSUER_UNREACHABLE', `did.json returned ${res.status}`);
  const body: unknown = await res.json().catch(() => null);
  const parsed = DidDocumentSchema.safeParse(Array.isArray(body) ? body[0] : body);
  if (!parsed.success || parsed.data.id !== did) throw new IssuerFetchError('UNKNOWN_ISSUER', 'did.json is not the issuer DID document');
  didDocCache.set(did, { doc: parsed.data, at: Date.now() });
  return parsed.data;
}

/**
 * Checks a signed record's issuer and signature, once, at attach.
 *
 * Trust rule: the DID must be on this deployment's Sunbird RC host and named after the
 * record's `organisationId`, and the proof key must belong to that DID. Only
 * `did.json` from that host and the bundled contexts are ever loaded.
 */
export async function checkSignedRecord(input: {
  record: Record<string, unknown>;
  issuerDid: string;
  organisationId: string;
  verificationMethod: string;
  didHost: string;
  fetchBaseUrl: string;
}): Promise<SignatureCheck> {
  const did = expectedDid(input.didHost, input.organisationId);
  if (input.issuerDid !== did || !input.verificationMethod.startsWith(`${did}#`)) {
    return { ok: false, error: 'UNTRUSTED_ISSUER', message: 'the issuer DID does not belong to the organisation on this host' };
  }
  let didDoc: z.infer<typeof DidDocumentSchema>;
  try {
    didDoc = await fetchDidDocument(did, input.organisationId, input.fetchBaseUrl);
  } catch (err) {
    if (err instanceof IssuerFetchError) return { ok: false, error: err.kind, message: err.message };
    throw err;
  }
  const documentLoader = (url: string) => {
    if (url === suiteContext.CONTEXT_URL) return Promise.resolve({ contextUrl: null, documentUrl: url, document: suiteContext.CONTEXT });
    if (url === did) return Promise.resolve({ contextUrl: null, documentUrl: url, document: didDoc });
    const method = didDoc.verificationMethod.find((vm) => vm.id === url);
    if (method) return Promise.resolve({ contextUrl: null, documentUrl: url, document: method });
    return Promise.reject(new Error(`refusing to load ${url}`));
  };
  const result = await jsigs.verify(input.record, {
    suite: new Ed25519Signature2020(),
    purpose: new jsigs.purposes.AssertionProofPurpose(),
    documentLoader,
  });
  return result.verified ? { ok: true } : { ok: false, error: 'INVALID_SIGNATURE', message: 'the signature does not match the record' };
}
