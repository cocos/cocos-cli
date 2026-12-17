import { EventEmitter } from 'events';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs';
import { createServer } from 'http';
import { tmpdir } from 'os';
import { join } from 'path';
import {
    OAUTH_CLIENT_ID,
    buildAuthorizeUrl,
    codeChallenge,
    createLoginCallbackServer,
    createPkcePair,
    exchangeAuthCode,
    OAUTH_ENDPOINTS,
    openBrowser,
    readSession,
    resolveAuthUrl,
    resolveEndpoints,
    resolveTokenUrl,
    revokeToken,
    runLogout,
    startLogin,
    windowsBrowserLaunch,
    writeSession,
    type AuthCodeGrant,
    type TokenSession,
} from './oauth';

/** RFC 6749 §5.1 token response: fields at the top level of the JSON object. */
function tokenResponse(data: Record<string, unknown>, status = 200): Response {
    return new Response(JSON.stringify({ token_type: 'Bearer', ...data }), { status });
}

/** A service that publishes no metadata: every metadata request is a 404, the rest goes to `token`. */
function withoutMetadata(token: typeof fetch): typeof fetch {
    return async (input, init) => (String(input).includes('/.well-known/') ? new Response('not found', { status: 404 }) : token(input, init));
}

/** A saved session that has not expired. */
const unexpired = () => Date.now() + 60 * 60 * 1000;

/** RFC 7636 Appendix B. */
const RFC_VERIFIER = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
const RFC_CHALLENGE = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';

const grant: AuthCodeGrant = { code: 'code', redirectUri: 'http://127.0.0.1:9/cb', codeVerifier: RFC_VERIFIER };

describe('oauth login', () => {
    it('sends a standard authorization request with an S256 challenge', () => {
        const url = new URL(buildAuthorizeUrl(`${OAUTH_ENDPOINTS.auth}/authorize`, 'http://127.0.0.1:9/cb', 'state-1', RFC_CHALLENGE));
        expect(OAUTH_CLIENT_ID).toBe('cocos-cli');
        expect(url.origin + url.pathname).toBe(`${OAUTH_ENDPOINTS.auth}/authorize`);
        expect(Object.fromEntries(url.searchParams)).toEqual({
            response_type: 'code',
            client_id: 'cocos-cli',
            redirect_uri: 'http://127.0.0.1:9/cb',
            state: 'state-1',
            code_challenge: RFC_CHALLENGE,
            code_challenge_method: 'S256',
        });
    });

    it('derives the challenge from the verifier as RFC 7636 does and never reuses a verifier', () => {
        expect(codeChallenge(RFC_VERIFIER)).toBe(RFC_CHALLENGE);
        const first = createPkcePair();
        const second = createPkcePair();
        expect(first.verifier).toMatch(/^[A-Za-z0-9\-._~]{43,128}$/);
        expect(first.challenge).toBe(codeChallenge(first.verifier));
        expect(first.challenge).not.toBe(first.verifier);
        expect(second.verifier).not.toBe(first.verifier);
    });

    it('keeps the full authorize URL on the Windows rundll32 opener', () => {
        const url = buildAuthorizeUrl(`${OAUTH_ENDPOINTS.auth}/authorize`, 'http://127.0.0.1:9/cb', 'state-1', RFC_CHALLENGE);
        const launch = windowsBrowserLaunch(url);
        expect(launch.command).toBe('rundll32.exe');
        expect(launch.args).toEqual(['url.dll,FileProtocolHandler', url]);
        expect(launch.args[1]).toContain('&redirect_uri=');
        expect(launch.args[1]).toContain('&state=');
        expect(launch.args[1]).toContain('&code_challenge_method=S256');
    });

    it('uses COCOS_AUTH_URL when it is set', () => {
        expect(resolveAuthUrl({ COCOS_AUTH_URL: 'https://auth.example.test/' } as NodeJS.ProcessEnv)).toBe('https://auth.example.test');
        expect(resolveAuthUrl({} as NodeJS.ProcessEnv)).toBe(OAUTH_ENDPOINTS.auth);
        expect(() => resolveAuthUrl({ COCOS_AUTH_URL: 'not a url' } as NodeJS.ProcessEnv)).toThrow('COCOS_AUTH_URL');
        expect(resolveAuthUrl({ COCOS_AUTH_URL: 'http://127.0.0.1:8080/' } as NodeJS.ProcessEnv)).toBe('http://127.0.0.1:8080');
        expect(() => resolveAuthUrl({ COCOS_AUTH_URL: 'http://evil.example/' } as NodeJS.ProcessEnv)).toThrow('https');
    });

    it('takes the token endpoint from COCOS_TOKEN_URL when it is on another address', () => {
        // Without it the token endpoint sits under the authorization address, path prefix included.
        expect(resolveTokenUrl({} as NodeJS.ProcessEnv)).toBe(OAUTH_ENDPOINTS.auth);
        expect(resolveTokenUrl({ COCOS_AUTH_URL: 'https://auth.example.test/oauth/' } as NodeJS.ProcessEnv)).toBe('https://auth.example.test/oauth');
        const env = { COCOS_AUTH_URL: 'https://auth.example.test/oauth', COCOS_TOKEN_URL: 'https://api.example.test/open/oauth2/' } as NodeJS.ProcessEnv;
        expect(resolveAuthUrl(env)).toBe('https://auth.example.test/oauth');
        expect(resolveTokenUrl(env)).toBe('https://api.example.test/open/oauth2');
        // The same rules as the authorization address: a URL, and https unless it is this machine.
        expect(() => resolveTokenUrl({ COCOS_TOKEN_URL: 'not a url' } as NodeJS.ProcessEnv)).toThrow('COCOS_TOKEN_URL');
        expect(() => resolveTokenUrl({ COCOS_TOKEN_URL: 'http://evil.example/' } as NodeJS.ProcessEnv)).toThrow('https');
        expect(resolveTokenUrl({ COCOS_TOKEN_URL: 'http://127.0.0.1:8080' } as NodeJS.ProcessEnv)).toBe('http://127.0.0.1:8080');
    });

    it('rejects a callback whose state does not match and does not claim sign-in success', async () => {
        const server = await createLoginCallbackServer('expected');
        try {
            expect(server.redirectUri).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/cb$/);
            const rejected = await fetch(`${server.redirectUri}?state=other&code=code-1`);
            expect(rejected.status).toBe(400);
            const forgedError = await fetch(`${server.redirectUri}?state=other&error=access_denied`);
            expect(forgedError.status).toBe(400);
            const empty = await fetch(`${server.redirectUri}?state=expected`);
            expect(empty.status).toBe(400);
            const accepted = fetch(`${server.redirectUri}?state=expected&code=code-1`);
            await expect(server.waitForCode()).resolves.toBe('code-1');
            const acceptedResponse = await accepted;
            expect(acceptedResponse.status).toBe(200);
            const body = await acceptedResponse.text();
            expect(body).toContain('Authorization received');
            expect(body).toContain('terminal');
            expect(body).not.toContain('Signed in');
        } finally {
            await server.close();
        }
    });

    it('ends the login when the authorization service redirects back with an error', async () => {
        const server = await createLoginCallbackServer('expected');
        try {
            const waiting = server.waitForCode().then(() => undefined, (error: Error) => error);
            const denied = await fetch(`${server.redirectUri}?state=expected&error=access_denied&error_description=secret-credential`);
            expect(await denied.text()).not.toContain('secret-credential');
            expect((await waiting)?.message).toBe('Sign-in was not completed (access_denied). Run cocos auth again.');
        } finally {
            await server.close();
        }

        const other = await createLoginCallbackServer('expected');
        try {
            const waiting = other.waitForCode().then(() => undefined, (error: Error) => error);
            await fetch(`${other.redirectUri}?state=expected&error=${encodeURIComponent('secret credential 1')}`);
            expect((await waiting)?.message).toBe('Sign-in was not completed. Run cocos auth again.');
        } finally {
            await other.close();
        }

        // A value with the shape of an error code that is not one of the OAuth error codes is not printed either.
        const unknown = await createLoginCallbackServer('expected');
        try {
            const waiting = unknown.waitForCode().then(() => undefined, (error: Error) => error);
            await fetch(`${unknown.redirectUri}?state=expected&error=secret_credential`);
            expect((await waiting)?.message).toBe('Sign-in was not completed. Run cocos auth again.');
        } finally {
            await unknown.close();
        }
    });

    it('validates the service URL before opening the browser', async () => {
        const previous = process.env.COCOS_AUTH_URL;
        process.env.COCOS_AUTH_URL = 'not a url';
        const lines: string[] = [];
        try {
            await expect(startLogin({
                sessionFile: join(tmpdir(), 'unused-auth.json'),
                timeoutMs: 1000,
                log: (line) => lines.push(line),
                open: () => {
                    throw new Error('browser must not open');
                },
            })).rejects.toThrow('COCOS_AUTH_URL');
            expect(lines).toEqual([]);
        } finally {
            if (previous === undefined) {
                delete process.env.COCOS_AUTH_URL;
            } else {
                process.env.COCOS_AUTH_URL = previous;
            }
        }
    });

    it('signs in against a service whose token endpoint is on another host than its sign-in page', async () => {
        const directory = mkdtempSync(join(tmpdir(), 'cocos-cli-oauth-'));
        const previous = { auth: process.env.COCOS_AUTH_URL, token: process.env.COCOS_TOKEN_URL };
        process.env.COCOS_AUTH_URL = 'https://auth.example.test/oauth';
        process.env.COCOS_TOKEN_URL = 'https://api.example.test/open/oauth2';
        let authorize: URL | undefined;
        const requested: string[] = [];
        try {
            await startLogin({
                sessionFile: join(directory, 'auth.json'),
                timeoutMs: 5000,
                log: () => undefined,
                fetchImpl: withoutMetadata(async (input) => {
                    requested.push(String(input));
                    // No refresh token: the service may grant this client an access token only.
                    return tokenResponse({ access_token: 'secret-access-token', expires_in: 3600 });
                }),
                open: (url) => {
                    authorize = new URL(url);
                    void fetch(`${authorize.searchParams.get('redirect_uri')}?state=${authorize.searchParams.get('state')}&code=the-code`);
                },
            });
            expect(`${authorize?.origin}${authorize?.pathname}`).toBe('https://auth.example.test/oauth/authorize');
            expect(requested).toEqual(['https://api.example.test/open/oauth2/token']);
            expect(readSession(join(directory, 'auth.json'))?.refresh_token).toBeUndefined();

            // A bad token address stops the login before the browser opens.
            process.env.COCOS_TOKEN_URL = 'http://evil.example/';
            await expect(startLogin({
                sessionFile: join(directory, 'auth.json'),
                timeoutMs: 1000,
                log: () => undefined,
                open: () => {
                    throw new Error('browser must not open');
                },
            })).rejects.toThrow('COCOS_TOKEN_URL');
        } finally {
            for (const [name, value] of [['COCOS_AUTH_URL', previous.auth], ['COCOS_TOKEN_URL', previous.token]] as const) {
                if (value === undefined) {
                    delete process.env[name];
                } else {
                    process.env[name] = value;
                }
            }
            rmSync(directory, { recursive: true, force: true });
        }
    });

    it('exchanges the code with the verifier of this attempt and stores the session without printing the token', async () => {
        const directory = mkdtempSync(join(tmpdir(), 'cocos-cli-oauth-'));
        const sessionFile = join(directory, 'auth.json');
        const lines: string[] = [];
        const secret = 'secret-access-token';
        let authorize: URL | undefined;
        let tokenForm: URLSearchParams | undefined;
        const started = Date.now();
        try {
            await startLogin({
                sessionFile,
                timeoutMs: 5000,
                log: (line) => lines.push(line),
                fetchImpl: withoutMetadata(async (input, init) => {
                    expect(String(input)).toBe(`${OAUTH_ENDPOINTS.auth}/token`);
                    expect(init?.method).toBe('POST');
                    expect(init?.redirect).toBe('error');
                    expect(new Headers(init?.headers).get('content-type')).toBe('application/x-www-form-urlencoded');
                    tokenForm = new URLSearchParams(String(init?.body));
                    return tokenResponse({
                        access_token: secret,
                        refresh_token: 'secret-refresh-token',
                        expires_in: 3600,
                    });
                }),
                open: (url) => {
                    authorize = new URL(url);
                    const redirectUri = authorize.searchParams.get('redirect_uri');
                    const state = authorize.searchParams.get('state');
                    void fetch(`${redirectUri}?state=${state}&code=the-code`);
                },
            });
            expect(authorize?.searchParams.get('client_id')).toBe('cocos-cli');
            expect(authorize?.searchParams.get('code_challenge_method')).toBe('S256');
            expect(authorize?.searchParams.get('redirect_uri')).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/cb$/);
            // The verifier never goes through the browser; the token request carries the one whose hash did.
            const verifier = tokenForm?.get('code_verifier') || '';
            expect(verifier).toMatch(/^[A-Za-z0-9\-._~]{43,128}$/);
            expect(authorize?.search).not.toContain(verifier);
            expect(codeChallenge(verifier)).toBe(authorize?.searchParams.get('code_challenge'));
            expect(Object.fromEntries(tokenForm!)).toEqual({
                grant_type: 'authorization_code',
                code: 'the-code',
                redirect_uri: authorize?.searchParams.get('redirect_uri'),
                client_id: 'cocos-cli',
                code_verifier: verifier,
            });
            const saved = JSON.parse(readFileSync(sessionFile, 'utf8')) as TokenSession;
            expect(saved.access_token).toBe(secret);
            expect(saved.refresh_token).toBe('secret-refresh-token');
            expect(saved.expire_at).toBeGreaterThanOrEqual(started + 3600 * 1000);
            expect(saved.expire_at).toBeLessThanOrEqual(Date.now() + 3600 * 1000);
            // Windows stat keeps 0666 after chmod 0600; only Unix reports the mode we set.
            if (process.platform !== 'win32') {
                expect(statSync(sessionFile).mode & 0o777).toBe(0o600);
            }
            expect(lines.join('\n')).not.toContain(secret);
            expect(lines.join('\n')).toContain('Signed in.');
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    });

    it('writes a session file over the previous one', () => {
        const directory = mkdtempSync(join(tmpdir(), 'cocos-cli-session-'));
        const sessionFile = join(directory, 'nested', 'auth.json');
        const session: TokenSession = {
            access_token: 'a',
            refresh_token: 'r',
            expire_at: 10,
        };
        const previous: TokenSession = {
            access_token: 'old-access',
            refresh_token: 'old-refresh',
            expire_at: 20,
        };
        try {
            writeSession(sessionFile, previous);
            writeSession(sessionFile, session);
            expect(readSession(sessionFile)).toEqual(session);
            expect(readdirSync(join(directory, 'nested'))).toEqual(['auth.json']);
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    });

    it('fails token exchange without echoing the response token', async () => {
        const fetchImpl = async () => tokenResponse({ access_token: 'hidden' });
        await expect(exchangeAuthCode('https://auth.example', grant, fetchImpl)).rejects.toThrow('Token response is incomplete.');
    });

    it('rejects an unusable expires_in before saving a session', async () => {
        for (const expiresIn of [Number.MAX_VALUE, 1.5, '3600', Number.MAX_SAFE_INTEGER]) {
            const fetchImpl = async () => tokenResponse({ access_token: 'a', refresh_token: 'r', expires_in: expiresIn });
            await expect(exchangeAuthCode('https://auth.example', grant, fetchImpl)).rejects.toThrow('Token response is incomplete.');
        }
    });

    it('accepts only a bearer token and does not require a refresh token', async () => {
        const mac = async () => new Response(JSON.stringify({ access_token: 'a', token_type: 'mac', expires_in: 3600 }), { status: 200 });
        await expect(exchangeAuthCode('https://auth.example', grant, mac)).rejects.toThrow('Token response is incomplete.');
        const emptyRefresh = async () => tokenResponse({ access_token: 'a', refresh_token: '', expires_in: 3600 });
        await expect(exchangeAuthCode('https://auth.example', grant, emptyRefresh)).rejects.toThrow('Token response is incomplete.');

        const directory = mkdtempSync(join(tmpdir(), 'cocos-cli-oauth-'));
        const sessionFile = join(directory, 'auth.json');
        try {
            const session = await exchangeAuthCode('https://auth.example', grant, async () => tokenResponse({ access_token: 'a', expires_in: 3600 }));
            expect(session).toEqual({ access_token: 'a', expire_at: expect.any(Number) });
            writeSession(sessionFile, session);
            expect(readSession(sessionFile)).toEqual(session);
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    });

    it('rejects an already expired token response and keeps the saved session', async () => {
        const directory = mkdtempSync(join(tmpdir(), 'cocos-cli-oauth-'));
        const sessionFile = join(directory, 'auth.json');
        const previous: TokenSession = { access_token: 'old-access', refresh_token: 'old-refresh', expire_at: unexpired() };
        const lines: string[] = [];
        try {
            writeSession(sessionFile, previous);
            await expect(startLogin({
                sessionFile,
                timeoutMs: 5000,
                log: (line) => lines.push(line),
                fetchImpl: withoutMetadata(async () => tokenResponse({
                    access_token: 'expired-access',
                    refresh_token: 'expired-refresh',
                    expires_in: 0,
                })),
                open: (url) => {
                    const parsed = new URL(url);
                    void fetch(`${parsed.searchParams.get('redirect_uri')}?state=${parsed.searchParams.get('state')}&code=the-code`);
                },
            })).rejects.toThrow('Token response has already expired.');
            expect(readSession(sessionFile)).toEqual(previous);
            expect(lines.join('\n')).not.toContain('Signed in.');
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    });

    it('reports a token error by its OAuth error code only, never the server text', async () => {
        const withCode = async () => new Response(JSON.stringify({ error: 'invalid_grant', error_description: 'rejected secret-credential' }), { status: 400 });
        const failure = await exchangeAuthCode('https://auth.example', grant, withCode).then(() => undefined, (error: Error) => error);
        expect(failure?.message).toBe('Token request failed (invalid_grant).');

        const withText = async () => new Response(JSON.stringify({ error: 'secret credential 1', error_description: 'secret-credential' }), { status: 400 });
        const opaque = await exchangeAuthCode('https://auth.example', grant, withText).then(() => undefined, (error: Error) => error);
        expect(opaque?.message).toBe('Token request failed: HTTP 400.');

        const unknownCode = async () => new Response(JSON.stringify({ error: 'secret_credential' }), { status: 400 });
        const unknown = await exchangeAuthCode('https://auth.example', grant, unknownCode).then(() => undefined, (error: Error) => error);
        expect(unknown?.message).toBe('Token request failed: HTTP 400.');

        const notJson = async () => new Response('<html>secret-credential</html>', { status: 502 });
        const gateway = await exchangeAuthCode('https://auth.example', grant, notJson).then(() => undefined, (error: Error) => error);
        expect(gateway?.message).toBe('Token request failed: HTTP 502.');
    });

    it('turns malformed token JSON into a fixed message', async () => {
        const fetchImpl = async () => new Response('not-json {"access_token":"leak"}', { status: 200 });
        await expect(exchangeAuthCode('https://auth.example', grant, fetchImpl)).rejects.toThrow('Token response is not valid JSON.');
        try {
            await exchangeAuthCode('https://auth.example', grant, fetchImpl);
            throw new Error('expected rejection');
        } catch (error) {
            expect(String(error)).not.toContain('leak');
            expect(String(error)).toContain('Token response is not valid JSON.');
        }
    });

    it('times out a stalled token exchange', async () => {
        const fetchImpl = async (_input: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
            const signal = init?.signal;
            if (!signal) {
                return;
            }
            const onAbort = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
            if (signal.aborted) {
                onAbort();
                return;
            }
            signal.addEventListener('abort', onAbort, { once: true });
        });
        await expect(exchangeAuthCode('https://auth.example', grant, fetchImpl as typeof fetch, 20))
            .rejects.toThrow('Token request timed out.');
    });

    it('rejects token exchange redirects so the code is not forwarded', async () => {
        const fetchImpl = async (_input: RequestInfo | URL, init?: RequestInit) => {
            expect(init?.redirect).toBe('error');
            throw new TypeError('unexpected redirect');
        };
        await expect(exchangeAuthCode('https://auth.example', grant, fetchImpl as typeof fetch))
            .rejects.toThrow('Token request failed: unexpected redirect.');
    });

    it('reports asynchronous browser launcher failures without crashing', async () => {
        const errors: Error[] = [];
        const fakeChild = new EventEmitter() as EventEmitter & { unref: () => void };
        fakeChild.unref = () => undefined;
        openBrowser('https://example.test/login', (error) => errors.push(error), () => fakeChild as any);
        fakeChild.emit('error', Object.assign(new Error('spawn xdg-open ENOENT'), { code: 'ENOENT' }));
        expect(errors).toHaveLength(1);
        expect(errors[0].message).toContain('ENOENT');
    });

    it('keeps waiting for the callback when opening the browser fails', async () => {
        const directory = mkdtempSync(join(tmpdir(), 'cocos-cli-oauth-manual-'));
        const sessionFile = join(directory, 'auth.json');
        const lines: string[] = [];
        try {
            const login = startLogin({
                sessionFile,
                timeoutMs: 5000,
                log: (line) => lines.push(line),
                open: () => {
                    throw new Error('spawn xdg-open ENOENT');
                },
                fetchImpl: withoutMetadata(async (_input, init) => {
                    expect(init?.redirect).toBe('error');
                    expect(new URLSearchParams(String(init?.body)).get('code')).toBe('manual-code');
                    return tokenResponse({
                        access_token: 'manual-access',
                        refresh_token: 'manual-refresh',
                        expires_in: 3600,
                    });
                }),
            });
            await new Promise<void>((resolve) => {
                const tick = () => {
                    if (lines.some((line) => line.includes('/authorize?'))) {
                        resolve();
                        return;
                    }
                    setImmediate(tick);
                };
                tick();
            });
            expect(lines.join('\n')).toContain('Could not open a browser:');
            expect(lines.join('\n')).toContain('Open the URL above in a browser to finish signing in.');
            const authorizeLine = lines.find((line) => line.includes('/authorize?'))!;
            const parsed = new URL(authorizeLine);
            const redirectUri = parsed.searchParams.get('redirect_uri')!;
            const state = parsed.searchParams.get('state')!;
            await fetch(`${redirectUri}?state=${state}&code=manual-code`);
            await login;
            expect(JSON.parse(readFileSync(sessionFile, 'utf8')).access_token).toBe('manual-access');
            expect(lines.join('\n')).toContain('Signed in.');
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    });
});

/** A metadata document for the service at `issuer` (RFC 8414). */
function metadataResponse(issuer: string, extra: Record<string, unknown> = {}): Response {
    return new Response(JSON.stringify({
        issuer,
        authorization_endpoint: `${issuer}/oauth2/auth`,
        token_endpoint: `${issuer}/oauth2/token`,
        ...extra,
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
}

describe('oauth login with a service that publishes metadata', () => {
    it('takes the endpoints from the metadata, and from the configured paths when there is none', async () => {
        const env = { COCOS_AUTH_URL: 'https://auth.example.test' } as NodeJS.ProcessEnv;
        const asked: string[] = [];
        const published: typeof fetch = async (input) => {
            asked.push(String(input));
            return metadataResponse('https://auth.example.test', {
                revocation_endpoint: 'https://auth.example.test/oauth2/revoke',
                authorization_response_iss_parameter_supported: true,
            });
        };
        expect(await resolveEndpoints(env, published)).toEqual({
            authorizationEndpoint: 'https://auth.example.test/oauth2/auth',
            tokenEndpoint: 'https://auth.example.test/oauth2/token',
            issuer: 'https://auth.example.test',
            issuerRequired: true,
            revocationEndpoint: 'https://auth.example.test/oauth2/revoke',
        });
        expect(asked).toEqual(['https://auth.example.test/.well-known/oauth-authorization-server']);

        // COCOS_TOKEN_URL is the user's word and wins over the metadata; the rest still comes from the metadata.
        const withToken = { ...env, COCOS_TOKEN_URL: 'https://api.example.test/open/oauth2' } as NodeJS.ProcessEnv;
        expect(await resolveEndpoints(withToken, published)).toMatchObject({
            authorizationEndpoint: 'https://auth.example.test/oauth2/auth',
            tokenEndpoint: 'https://api.example.test/open/oauth2/token',
            issuer: 'https://auth.example.test',
        });

        const none = withoutMetadata(async () => {
            throw new Error('only metadata is asked for here');
        });
        expect(await resolveEndpoints(env, none)).toEqual({
            authorizationEndpoint: 'https://auth.example.test/authorize',
            tokenEndpoint: 'https://auth.example.test/token',
            issuerRequired: false,
        });
        expect(await resolveEndpoints(withToken, none)).toEqual({
            authorizationEndpoint: 'https://auth.example.test/authorize',
            tokenEndpoint: 'https://api.example.test/open/oauth2/token',
            issuerRequired: false,
        });
    });

    it('checks both addresses before it asks the network for anything', async () => {
        const asked: string[] = [];
        const record: typeof fetch = async (input) => {
            asked.push(String(input));
            return new Response('not found', { status: 404 });
        };
        await expect(resolveEndpoints({ COCOS_AUTH_URL: 'http://evil.example' } as NodeJS.ProcessEnv, record)).rejects.toThrow('COCOS_AUTH_URL');
        await expect(resolveEndpoints({ COCOS_TOKEN_URL: 'http://evil.example' } as NodeJS.ProcessEnv, record)).rejects.toThrow('COCOS_TOKEN_URL');
        expect(asked).toEqual([]);
    });

    it('refuses a callback from another issuer, and one without an issuer when the service always sends it', async () => {
        const issuer = 'https://auth.example.test';
        const answer = async (query: string, expected: { value: string; required: boolean } | undefined) => {
            const server = await createLoginCallbackServer('expected', expected);
            try {
                const waiting = server.waitForCode().then((code) => `code:${code}`, (error: Error) => error.message);
                const response = await fetch(`${server.redirectUri}?state=expected&${query}`);
                return { status: response.status, page: await response.text(), result: await waiting };
            } finally {
                await server.close();
            }
        };
        const other = encodeURIComponent('https://secret-credential.example');

        const wrong = await answer(`code=the-code&iss=${other}`, { value: issuer, required: false });
        expect(wrong.status).toBe(400);
        expect(wrong.result).toBe('The sign-in response came from another service than the one asked. Run cocos auth again.');
        // What the other party sent is not repeated, in the terminal or on the page.
        expect(wrong.result + wrong.page).not.toContain('secret-credential');

        // An error response is held to the same rule: its error is not believed, or printed.
        const wrongError = await answer(`error=access_denied&iss=${other}`, { value: issuer, required: false });
        expect(wrongError.result).toBe('The sign-in response came from another service than the one asked. Run cocos auth again.');

        const missing = await answer('code=the-code', { value: issuer, required: true });
        expect(missing.status).toBe(400);
        expect(missing.result).toBe('The sign-in response does not name the service that sent it. Run cocos auth again.');

        // A service that has not said it always sends `iss` may leave it out.
        expect((await answer('code=the-code', { value: issuer, required: false })).result).toBe('code:the-code');
        expect((await answer(`code=the-code&iss=${encodeURIComponent(issuer)}`, { value: issuer, required: true })).result).toBe('code:the-code');
        // Without metadata no issuer is known, and nothing is checked.
        expect((await answer(`code=the-code&iss=${other}`, undefined)).result).toBe('code:the-code');
    });

    it('keeps waiting when a request with the wrong state also names the wrong issuer', async () => {
        const server = await createLoginCallbackServer('expected', { value: 'https://auth.example.test', required: true });
        try {
            const waiting = server.waitForCode();
            const stray = await fetch(`${server.redirectUri}?state=other&code=x&iss=${encodeURIComponent('https://evil.example')}`);
            expect(stray.status).toBe(400);
            await fetch(`${server.redirectUri}?state=expected&code=the-code&iss=${encodeURIComponent('https://auth.example.test')}`);
            expect(await waiting).toBe('the-code');
        } finally {
            await server.close();
        }
    });

    it('signs in to and out of a local service through its metadata', async () => {
        const directory = mkdtempSync(join(tmpdir(), 'cocos-cli-oauth-service-'));
        const sessionFile = join(directory, 'auth.json');
        const requests: { method: string; path: string; body: URLSearchParams }[] = [];
        let base = '';
        // A small authorization service: metadata, a token endpoint and a revocation endpoint, none under the default paths.
        const service = createServer((request, response) => {
            const chunks: Buffer[] = [];
            request.on('data', (chunk: Buffer) => chunks.push(chunk));
            request.on('end', () => {
                const path = (request.url || '/').split('?')[0];
                requests.push({ method: request.method || '', path, body: new URLSearchParams(Buffer.concat(chunks).toString('utf8')) });
                const json = (status: number, body: unknown) => {
                    response.writeHead(status, { 'Content-Type': 'application/json' });
                    response.end(JSON.stringify(body));
                };
                if (path === '/.well-known/oauth-authorization-server') {
                    json(200, {
                        issuer: base,
                        authorization_endpoint: `${base}/oauth2/auth`,
                        token_endpoint: `${base}/oauth2/token`,
                        revocation_endpoint: `${base}/oauth2/revoke`,
                        authorization_response_iss_parameter_supported: true,
                    });
                } else if (path === '/oauth2/token') {
                    json(200, { token_type: 'Bearer', access_token: 'secret-access-token', refresh_token: 'secret-refresh-token', expires_in: 3600 });
                } else if (path === '/oauth2/revoke') {
                    json(200, {});
                } else {
                    json(404, { error: 'not_found' });
                }
            });
        });
        await new Promise<void>((resolve) => service.listen(0, '127.0.0.1', resolve));
        const address = service.address();
        base = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
        const previous = { auth: process.env.COCOS_AUTH_URL, token: process.env.COCOS_TOKEN_URL };
        process.env.COCOS_AUTH_URL = base;
        delete process.env.COCOS_TOKEN_URL;
        const lines: string[] = [];
        let authorize: URL | undefined;
        try {
            await startLogin({
                sessionFile,
                timeoutMs: 5000,
                log: (line) => lines.push(line),
                open: (url) => {
                    // The browser's part: the service sends the user back with a code and its issuer.
                    authorize = new URL(url);
                    const back = new URL(authorize.searchParams.get('redirect_uri')!);
                    back.searchParams.set('state', authorize.searchParams.get('state')!);
                    back.searchParams.set('code', 'the-code');
                    back.searchParams.set('iss', base);
                    void fetch(back);
                },
            });
            expect(`${authorize?.origin}${authorize?.pathname}`).toBe(`${base}/oauth2/auth`);
            const token = requests.find((request) => request.path === '/oauth2/token');
            expect(token?.method).toBe('POST');
            expect(token?.body.get('code')).toBe('the-code');
            expect(codeChallenge(token?.body.get('code_verifier') || '')).toBe(authorize?.searchParams.get('code_challenge'));
            expect(readSession(sessionFile)).toEqual({
                access_token: 'secret-access-token',
                refresh_token: 'secret-refresh-token',
                expire_at: expect.any(Number),
                revocation_endpoint: `${base}/oauth2/revoke`,
            });

            // Signing out goes back to the service that issued the session, whatever the environment says by then.
            process.env.COCOS_AUTH_URL = 'https://elsewhere.example.test';
            await runLogout(sessionFile, (line) => lines.push(line));
            const revoke = requests.find((request) => request.path === '/oauth2/revoke');
            expect(revoke?.method).toBe('POST');
            expect(Object.fromEntries(revoke!.body)).toEqual({
                token: 'secret-refresh-token',
                token_type_hint: 'refresh_token',
                client_id: 'cocos-cli',
            });
            expect(existsSync(sessionFile)).toBe(false);
            expect(lines.slice(-1)).toEqual(['Signed out.']);
            expect(lines.join('\n')).not.toContain('secret-');
        } finally {
            for (const [name, value] of [['COCOS_AUTH_URL', previous.auth], ['COCOS_TOKEN_URL', previous.token]] as const) {
                if (value === undefined) {
                    delete process.env[name];
                } else {
                    process.env[name] = value;
                }
            }
            await new Promise<void>((resolve) => service.close(() => resolve()));
            rmSync(directory, { recursive: true, force: true });
        }
    });

    it('signs out on this machine whatever the service answers, and without a request when there is nothing to revoke', async () => {
        const directory = mkdtempSync(join(tmpdir(), 'cocos-cli-oauth-logout-'));
        const sessionFile = join(directory, 'auth.json');
        const endpoint = 'https://auth.example.test/oauth2/revoke';
        const signOut = async (session: TokenSession | string | undefined, fetchImpl: typeof fetch) => {
            if (typeof session === 'string') {
                writeFileSync(sessionFile, session);
            } else if (session) {
                writeSession(sessionFile, session);
            }
            const lines: string[] = [];
            await runLogout(sessionFile, (line) => lines.push(line), fetchImpl);
            expect(existsSync(sessionFile)).toBe(false);
            return lines;
        };
        const never: typeof fetch = async () => {
            throw new Error('no request is expected');
        };
        const notConfirmed = ['The service did not confirm that the login is revoked. It is removed from this machine.', 'Signed out.'];
        try {
            // The service refuses, is not there, or points elsewhere: the login is gone from this machine all the same.
            const full: TokenSession = { access_token: 'a', refresh_token: 'secret-refresh-token', expire_at: unexpired(), revocation_endpoint: endpoint };
            const refused: typeof fetch = async () => new Response(JSON.stringify({ error: 'server_error', error_description: 'secret-credential' }), { status: 500 });
            expect(await signOut(full, refused)).toEqual(notConfirmed);
            const down: typeof fetch = async () => {
                throw new TypeError('connect ECONNREFUSED secret-credential');
            };
            expect(await signOut(full, down)).toEqual(notConfirmed);
            const redirected: typeof fetch = async (_input, init) => {
                expect(init?.redirect).toBe('error');
                throw new TypeError('unexpected redirect');
            };
            expect(await signOut(full, redirected)).toEqual(notConfirmed);

            // Nothing to revoke: no refresh token, or a service that never said where to revoke.
            expect(await signOut({ access_token: 'a', expire_at: unexpired(), revocation_endpoint: endpoint }, never)).toEqual(['Signed out.']);
            expect(await signOut({ access_token: 'a', refresh_token: 'r', expire_at: unexpired() }, never)).toEqual(['Signed out.']);
            // A session file that names an address sign-in would refuse is not a session; the token is not sent there.
            const tampered = JSON.stringify({ access_token: 'a', refresh_token: 'r', expire_at: unexpired(), revocation_endpoint: 'http://evil.example/revoke' });
            expect(await signOut(tampered, never)).toEqual(['Signed out.']);
            expect(await signOut(undefined, never)).toEqual(['Not signed in.']);
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    });

    it('a sign-out that completes while an approved sign-in waits for its token response ends that sign-in', async () => {
        const endpoint = 'https://auth.example.test/oauth2/revoke';
        const never: typeof fetch = async () => {
            throw new Error('no request is expected');
        };
        for (const earlier of [undefined, { access_token: 'earlier', expire_at: unexpired() }] as (TokenSession | undefined)[]) {
            const directory = mkdtempSync(join(tmpdir(), 'cocos-cli-oauth-race-'));
            const sessionFile = join(directory, 'auth.json');
            if (earlier) {
                writeSession(sessionFile, earlier);
            }
            const lines: string[] = [];
            const signOut: string[] = [];
            try {
                const login = startLogin({
                    sessionFile,
                    timeoutMs: 5000,
                    log: (line) => lines.push(line),
                    // The token request has arrived at the service: the sign-out runs to its end, then the service answers.
                    fetchImpl: withoutMetadata(async () => {
                        await runLogout(sessionFile, (line) => signOut.push(line), never);
                        return tokenResponse({ access_token: 'from-the-earlier-sign-in', refresh_token: 'r', expires_in: 3600 });
                    }),
                    open: (url) => {
                        const authorize = new URL(url);
                        void fetch(`${authorize.searchParams.get('redirect_uri')}?state=${authorize.searchParams.get('state')}&code=the-code`);
                    },
                });
                await expect(login).rejects.toThrow('Signed out while this sign-in was in progress. Run cocos auth again.');
                expect(signOut).toEqual([earlier ? 'Signed out.' : 'Not signed in.']);
                expect(lines).not.toContain('Signed in.');
                expect(existsSync(sessionFile)).toBe(false);
                expect(readSession(sessionFile)).toBeUndefined();

                // The next sign-in is one from after the sign-out, and stays until the next sign-out.
                const session: TokenSession = { access_token: 'next', refresh_token: 'next-refresh', expire_at: unexpired(), revocation_endpoint: endpoint };
                writeSession(sessionFile, session);
                expect(readSession(sessionFile)).toEqual(session);
                let revoked = '';
                await runLogout(sessionFile, () => undefined, async (_input, init) => {
                    revoked = new URLSearchParams(String(init?.body)).get('token') || '';
                    return new Response('{}', { status: 200 });
                });
                expect(revoked).toBe('next-refresh');
                expect(readSession(sessionFile)).toBeUndefined();
            } finally {
                rmSync(directory, { recursive: true, force: true });
            }
        }
    });

    it('a sign-out between the last check of a sign-in and its write leaves no session either', async () => {
        const directory = mkdtempSync(join(tmpdir(), 'cocos-cli-oauth-race-'));
        const sessionFile = join(directory, 'auth.json');
        const fs = require('fs') as typeof import('fs');
        const rename = fs.renameSync.bind(fs);
        const renaming = jest.spyOn(fs, 'renameSync');
        try {
            // Another process signs out after this sign-in has checked and before its session file is in place.
            renaming.mockImplementation((from, to) => {
                if (to === sessionFile) {
                    writeFileSync(`${sessionFile}.signed-out`, 'the-sign-out-of-another-process');
                }
                rename(from, to);
            });
            const lines: string[] = [];
            await expect(startLogin({
                sessionFile,
                timeoutMs: 5000,
                log: (line) => lines.push(line),
                fetchImpl: withoutMetadata(async () => tokenResponse({ access_token: 'from-the-earlier-sign-in', expires_in: 3600 })),
                open: (url) => {
                    const authorize = new URL(url);
                    void fetch(`${authorize.searchParams.get('redirect_uri')}?state=${authorize.searchParams.get('state')}&code=the-code`);
                },
            })).rejects.toThrow('Signed out while this sign-in was in progress. Run cocos auth again.');
            expect(lines).not.toContain('Signed in.');
            expect(existsSync(sessionFile)).toBe(false);
            expect(readSession(sessionFile)).toBeUndefined();
        } finally {
            renaming.mockRestore();
            rmSync(directory, { recursive: true, force: true });
        }
    });

    it('does not take a file left by a sign-in from before the last sign-out for a session, and signing out revokes and removes it', async () => {
        const directory = mkdtempSync(join(tmpdir(), 'cocos-cli-oauth-race-'));
        const sessionFile = join(directory, 'auth.json');
        const endpoint = 'https://auth.example.test/oauth2/revoke';
        const left = { access_token: 'left', refresh_token: 'left-refresh', expire_at: unexpired(), revocation_endpoint: endpoint };
        try {
            // No sign-out mark on this machine, and a file that names one; then a mark, and files that name another or none.
            writeFileSync(sessionFile, JSON.stringify({ ...left, signed_out: 'earlier' }));
            expect(readSession(sessionFile)).toBeUndefined();
            writeFileSync(`${sessionFile}.signed-out`, 'current');
            expect(readSession(sessionFile)).toBeUndefined();
            writeFileSync(sessionFile, JSON.stringify(left));
            expect(readSession(sessionFile)).toBeUndefined();
            writeFileSync(sessionFile, JSON.stringify({ ...left, signed_out: 'current' }));
            expect(readSession(sessionFile)).toEqual(left);

            writeFileSync(sessionFile, JSON.stringify({ ...left, signed_out: 'earlier' }));
            const revoked: string[] = [];
            const lines: string[] = [];
            await runLogout(sessionFile, (line) => lines.push(line), async (input, init) => {
                revoked.push(`${String(input)} ${new URLSearchParams(String(init?.body)).get('token')}`);
                return new Response('{}', { status: 200 });
            });
            expect(revoked).toEqual([`${endpoint} left-refresh`]);
            expect(lines).toEqual(['Signed out.']);
            expect(existsSync(sessionFile)).toBe(false);
            expect(readFileSync(`${sessionFile}.signed-out`, 'utf8')).not.toBe('current');
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    });

    it('does not wait on a revocation endpoint that does not answer', async () => {
        const stalled = async (_input: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
        });
        expect(await revokeToken('https://auth.example.test/oauth2/revoke', 'r', stalled as typeof fetch, 20)).toBe(false);
    });
});
