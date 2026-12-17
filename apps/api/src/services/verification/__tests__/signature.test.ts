import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import jsigs from 'jsonld-signatures';
import { Ed25519Signature2020, suiteContext } from '@digitalbazaar/ed25519-signature-2020';
import { Ed25519VerificationKey2020 } from '@digitalbazaar/ed25519-verification-key-2020';
import { checkSignedRecord, expectedDid } from '../signature.js';

const HOST = 'rc.example.org';
const ORG = '7c1e4b2a-5d3f-4e8a-9b61-2f0c8d4a1e37';
const DID = expectedDid(HOST, ORG);

async function signedFixture() {
  const key = await Ed25519VerificationKey2020.generate({ id: `${DID}#key-0`, controller: DID });
  const didDoc = {
    '@context': ['https://www.w3.org/ns/did/v1'],
    id: DID,
    verificationMethod: [
      { id: key.id, type: 'Ed25519VerificationKey2020', controller: DID, publicKeyMultibase: key.publicKeyMultibase },
    ],
    assertionMethod: [key.id],
  };
  const documentLoader = async (url: string) => {
    if (url === suiteContext.CONTEXT_URL) return { contextUrl: null, documentUrl: url, document: suiteContext.CONTEXT };
    if (url === DID) return { contextUrl: null, documentUrl: url, document: didDoc };
    if (url === key.id) return { contextUrl: null, documentUrl: url, document: didDoc.verificationMethod[0] };
    throw new Error(`unexpected ${url}`);
  };
  const record = await jsigs.sign(
    {
      '@context': [{ '@vocab': 'https://bluedotseconomy.org/ns/verification#' }, suiteContext.CONTEXT_URL],
      id: 'urn:uuid:5b8e2f4c-9a1d-4c3e-8f7b-0d6a2e1c9b54',
      type: 'BlueDotsVerification',
      issuer: { id: DID, name: 'Example Organisation' },
      organisationId: ORG,
      profileRef: 'a3d9c6e1-0f2b-4b7a-9e58-6c1d2f3a4b5c',
      profileType: 'seeker',
      attributes: { name: { hash: 'aa', required: true } },
      issuedAt: '2026-12-09T10:00:00Z',
    },
    { suite: new Ed25519Signature2020({ key }), purpose: new jsigs.purposes.AssertionProofPurpose(), documentLoader }
  );
  return { record, didDoc, method: key.id };
}

function serveDidDoc(body: unknown, status = 200) {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(body), { status })));
}

const check = (record: Record<string, unknown>, method: string, organisationId = ORG) =>
  checkSignedRecord({
    record,
    issuerDid: expectedDid(HOST, organisationId),
    organisationId,
    verificationMethod: method,
    didHost: HOST,
    fetchBaseUrl: `https://${HOST}`,
  });

describe('checkSignedRecord', () => {
  let fixture: Awaited<ReturnType<typeof signedFixture>>;
  beforeAll(async () => {
    fixture = await signedFixture();
  });
  afterEach(() => vi.unstubAllGlobals());

  it('accepts a record signed by the organisation DID on this host', async () => {
    const { record, didDoc, method } = fixture;
    serveDidDoc([didDoc]);
    expect(await check(record, method)).toEqual({ ok: true });
  });

  it('rejects a record changed after signing', async () => {
    const { record, didDoc, method } = fixture;
    serveDidDoc(didDoc);
    const tampered = { ...record, attributes: { name: { hash: 'bb', required: true } } };
    expect(await check(tampered, method)).toMatchObject({ ok: false, error: 'INVALID_SIGNATURE' });
  });

  it('rejects a DID that does not match the claimed organisation, without fetching', async () => {
    const { record, method } = fixture;
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const result = await checkSignedRecord({
      record,
      issuerDid: DID,
      organisationId: 'another-org',
      verificationMethod: method,
      didHost: HOST,
      fetchBaseUrl: `https://${HOST}`,
    });
    expect(result).toMatchObject({ ok: false, error: 'UNTRUSTED_ISSUER' });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('reports an unknown issuer on a 404 did.json', async () => {
    const otherOrg = '0b0e1a3d-0000-4000-8000-000000000001';
    serveDidDoc({}, 404);
    expect(await check(fixture.record, `${expectedDid(HOST, otherOrg)}#key-0`, otherOrg)).toMatchObject({
      ok: false,
      error: 'UNKNOWN_ISSUER',
    });
  });
});
