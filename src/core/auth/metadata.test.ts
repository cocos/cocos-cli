import { discoverMetadata, metadataUrls, readMetadata } from './metadata';

const ISSUER = 'https://auth.example.test';

function document(issuer: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        issuer,
        authorization_endpoint: `${issuer}/oauth2/auth`,
        token_endpoint: `${issuer}/oauth2/token`,
        ...extra,
    };
}

function json(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

describe('authorization service metadata', () => {
    it('asks at the RFC 8414 address first, then at the address appended to the issuer', () => {
        expect(metadataUrls(ISSUER)).toEqual([`${ISSUER}/.well-known/oauth-authorization-server`]);
        expect(metadataUrls(`${ISSUER}/`)).toEqual([`${ISSUER}/.well-known/oauth-authorization-server`]);
        expect(metadataUrls(`${ISSUER}/oauth`)).toEqual([
            `${ISSUER}/.well-known/oauth-authorization-server/oauth`,
            `${ISSUER}/oauth/.well-known/oauth-authorization-server`,
        ]);
    });

    it('reads the endpoints, the issuer and whether the service always names itself', () => {
        expect(readMetadata(document(ISSUER), ISSUER)).toEqual({
            issuer: ISSUER,
            authorizationEndpoint: `${ISSUER}/oauth2/auth`,
            tokenEndpoint: `${ISSUER}/oauth2/token`,
            issOnAuthorizationResponse: false,
        });
        expect(readMetadata(document(ISSUER, {
            authorization_response_iss_parameter_supported: true,
        }), ISSUER)).toEqual({
            issuer: ISSUER,
            authorizationEndpoint: `${ISSUER}/oauth2/auth`,
            tokenEndpoint: `${ISSUER}/oauth2/token`,
            issOnAuthorizationResponse: true,
        });
        // Only `true` counts as the service's word.
        expect(readMetadata(document(ISSUER, { authorization_response_iss_parameter_supported: 'true' }), ISSUER)?.issOnAuthorizationResponse).toBe(false);
    });

    it('does not use metadata that names another issuer', () => {
        expect(readMetadata(document('https://other.example.test'), ISSUER)).toBeUndefined();
        expect(readMetadata(document(ISSUER), `${ISSUER}/oauth`)).toBeUndefined();
        // Issuers are identifiers and are compared as written (RFC 8414 §3.3): a slash at the end makes another one.
        expect(readMetadata(document(ISSUER), `${ISSUER}/`)).toBeUndefined();
        expect(readMetadata(document(`${ISSUER}/`), ISSUER)).toBeUndefined();
        expect(readMetadata(document(`${ISSUER}/`), `${ISSUER}/`)?.issuer).toBe(`${ISSUER}/`);
        expect(readMetadata(document('https://AUTH.example.test'), ISSUER)).toBeUndefined();
        expect(readMetadata({ ...document(ISSUER), issuer: undefined }, ISSUER)).toBeUndefined();
    });

    it('does not use metadata whose endpoints sign-in would not talk to', () => {
        expect(readMetadata(document(ISSUER, { token_endpoint: 'http://auth.example.test/token' }), ISSUER)).toBeUndefined();
        expect(readMetadata(document(ISSUER, { authorization_endpoint: 'not a url' }), ISSUER)).toBeUndefined();
        expect(readMetadata(document(ISSUER, { token_endpoint: undefined }), ISSUER)).toBeUndefined();
        // A service on the network may not point at plain http on this machine; a local service may.
        expect(readMetadata(document(ISSUER, { token_endpoint: 'http://127.0.0.1:8080/token' }), ISSUER)).toBeUndefined();
        const local = 'http://127.0.0.1:8080';
        expect(readMetadata(document(local), local)?.tokenEndpoint).toBe(`${local}/oauth2/token`);
    });

    it('finds metadata under either address and asks for it without following redirects', async () => {
        const asked: string[] = [];
        const base = `${ISSUER}/oauth`;
        const fetchImpl: typeof fetch = async (input, init) => {
            asked.push(String(input));
            expect(init?.redirect).toBe('error');
            expect(init?.method).toBe('GET');
            // The first address answers for the host as a whole, which is another issuer.
            return String(input).endsWith('/oauth') ? json(document(ISSUER)) : json(document(base));
        };
        expect((await discoverMetadata(base, fetchImpl))?.tokenEndpoint).toBe(`${base}/oauth2/token`);
        expect(asked).toEqual([
            `${ISSUER}/.well-known/oauth-authorization-server/oauth`,
            `${ISSUER}/oauth/.well-known/oauth-authorization-server`,
        ]);
    });

    it('treats every failure as a service without metadata', async () => {
        const cases: Record<string, typeof fetch> = {
            'not found': async () => new Response('not found', { status: 404 }),
            // A single-page site answers 200 with its page for any path.
            'a page': async () => new Response('<!doctype html><html></html>', { status: 200, headers: { 'Content-Type': 'text/html' } }),
            'not an object': async () => json(['issuer']),
            'a redirect': async () => {
                throw new TypeError('unexpected redirect');
            },
            'no answer': async (_input, init) => new Promise<Response>((_resolve, reject) => {
                init?.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
            }),
        };
        for (const [name, fetchImpl] of Object.entries(cases)) {
            expect([name, await discoverMetadata(ISSUER, fetchImpl, 20)]).toEqual([name, undefined]);
        }
    });

    it('asks for the metadata of an issuer that ends in a slash at the address without it, and holds the document to the issuer as written', async () => {
        const asked: string[] = [];
        const serving = (issuer: string): typeof fetch => async (input) => {
            asked.push(String(input));
            return json(document(issuer));
        };
        expect((await discoverMetadata(`${ISSUER}/`, serving(`${ISSUER}/`)))?.issuer).toBe(`${ISSUER}/`);
        expect(await discoverMetadata(`${ISSUER}/`, serving(ISSUER))).toBeUndefined();
        expect(await discoverMetadata(ISSUER, serving(`${ISSUER}/`))).toBeUndefined();
        expect(new Set(asked)).toEqual(new Set([`${ISSUER}/.well-known/oauth-authorization-server`]));
    });
});
