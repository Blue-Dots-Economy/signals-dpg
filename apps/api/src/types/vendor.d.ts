declare module 'jsonld-signatures' {
  type DocumentLoader = (url: string) => Promise<{ contextUrl: null; documentUrl: string; document: unknown }>;
  type VerifyResult = { verified: boolean; error?: unknown };
  const jsigs: {
    verify(document: unknown, options: { suite: unknown; purpose: unknown; documentLoader: DocumentLoader }): Promise<VerifyResult>;
    sign(document: unknown, options: { suite: unknown; purpose: unknown; documentLoader: DocumentLoader }): Promise<Record<string, unknown>>;
    purposes: { AssertionProofPurpose: new () => unknown };
  };
  export default jsigs;
}

declare module '@digitalbazaar/ed25519-signature-2020' {
  export class Ed25519Signature2020 {
    constructor(options?: { key?: unknown });
  }
  export const suiteContext: { CONTEXT_URL: string; CONTEXT: unknown };
}

declare module '@digitalbazaar/ed25519-verification-key-2020' {
  export class Ed25519VerificationKey2020 {
    static generate(options?: { id?: string; controller?: string }): Promise<Ed25519VerificationKey2020>;
    id: string;
    controller: string;
    publicKeyMultibase: string;
  }
}
