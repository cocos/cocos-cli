import { EventEmitter } from 'events';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs';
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
    resolveClientId,
    resolveEndpoints,
    resolveIssuer,
    resolveTokenUrl,
    sessionClientId,
    sudDeploymentIssuer,
    sudOauthBases,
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
        // The issuer is the address as it is written; only the paths under it leave the slash out.
        expect(resolveIssuer({ COCOS_AUTH_URL: ' https://auth.example.test/ ' } as NodeJS.ProcessEnv)).toBe('https://auth.example.test/');
        expect(resolveIssuer({} as NodeJS.ProcessEnv)).toBe(OAUTH_ENDPOINTS.auth);
        expect(() => resolveIssuer({ COCOS_AUTH_URL: 'http://evil.example/' } as NodeJS.ProcessEnv)).toThrow('https');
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

    it('signs in as cocos-cli unless COCOS_OAUTH_CLIENT_ID names another client', () => {
        expect(resolveClientId({})).toBe(OAUTH_CLIENT_ID);
        expect(resolveClientId({ COCOS_OAUTH_CLIENT_ID: '   ' })).toBe(OAUTH_CLIENT_ID);
        expect(resolveClientId({ COCOS_OAUTH_CLIENT_ID: ' trae-connector ' })).toBe('trae-connector');
        for (const value of ['two words', 'tab\tbed', 'caf\u00e9', 'line\nbreak']) {
            expect(() => resolveClientId({ COCOS_OAUTH_CLIENT_ID: value })).toThrow('COCOS_OAUTH_CLIENT_ID is not a valid client id.');
        }
        // A session written before clients could be chosen belongs to the default client.
        expect(sessionClientId({ access_token: 'a', expire_at: unexpired() })).toBe(OAUTH_CLIENT_ID);
        expect(sessionClientId({ access_token: 'a', expire_at: unexpired(), client_id: 'trae-connector' })).toBe('trae-connector');
    });

    it('signs in as cocos-cli only: with another client named it refuses before the browser opens and keeps the stored sign-in', async () => {
        const directory = mkdtempSync(join(tmpdir(), 'cocos-cli-oauth-'));
        const sessionFile = join(directory, 'auth.json');
        const previous = process.env.COCOS_OAUTH_CLIENT_ID;
        const stored = { access_token: 'stored-access-token', expire_at: unexpired(), client_id: 'cocos-cli' };
        writeFileSync(sessionFile, JSON.stringify(stored));
        const refused = (timeoutMs: number) => startLogin({
            sessionFile,
            timeoutMs,
            log: () => undefined,
            fetchImpl: async () => {
                throw new Error('nothing must be requested');
            },
            open: () => {
                throw new Error('browser must not open');
            },
        });
        try {
            process.env.COCOS_OAUTH_CLIENT_ID = 'trae-connector';
            await expect(refused(5000)).rejects.toThrow('cocos auth signs in as the client cocos-cli, and COCOS_OAUTH_CLIENT_ID names trae-connector.');
            expect(JSON.parse(readFileSync(sessionFile, 'utf8'))).toEqual(stored);

            // A client id that cannot be one stops the login the same way.
            process.env.COCOS_OAUTH_CLIENT_ID = 'two words';
            await expect(refused(1000)).rejects.toThrow('COCOS_OAUTH_CLIENT_ID is not a valid client id.');
            expect(JSON.parse(readFileSync(sessionFile, 'utf8'))).toEqual(stored);

            // Naming the client of this program is the same as naming none.
            process.env.COCOS_OAUTH_CLIENT_ID = 'cocos-cli';
            let authorize: URL | undefined;
            let tokenForm: URLSearchParams | undefined;
            await startLogin({
                sessionFile,
                timeoutMs: 5000,
                log: () => undefined,
                fetchImpl: async (_input, init) => {
                    tokenForm = new URLSearchParams(String(init?.body));
                    return tokenResponse({ access_token: 'secret-access-token', expires_in: 3600 });
                },
                open: (url) => {
                    authorize = new URL(url);
                    void fetch(`${authorize.searchParams.get('redirect_uri')}?state=${authorize.searchParams.get('state')}&code=the-code`);
                },
            });
            expect(authorize?.searchParams.getAll('client_id')).toEqual(['cocos-cli']);
            expect(tokenForm?.getAll('client_id')).toEqual(['cocos-cli']);
            expect(readSession(sessionFile)).toMatchObject({ access_token: 'secret-access-token', client_id: 'cocos-cli' });
        } finally {
            if (previous === undefined) {
                delete process.env.COCOS_OAUTH_CLIENT_ID;
            } else {
                process.env.COCOS_OAUTH_CLIENT_ID = previous;
            }
            rmSync(directory, { recursive: true, force: true });
        }
    });

    it('does not read a session whose client is not a name', () => {
        const directory = mkdtempSync(join(tmpdir(), 'cocos-cli-oauth-'));
        const sessionFile = join(directory, 'auth.json');
        try {
            for (const client of ['', 7, null]) {
                writeFileSync(sessionFile, JSON.stringify({ access_token: 'a', expire_at: unexpired(), client_id: client }));
                expect(readSession(sessionFile)).toBeUndefined();
            }
        } finally {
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
                    expect(String(input)).toBe(`${OAUTH_ENDPOINTS.auth}/api/open/oauth2/token`);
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
            expect(saved.client_id).toBe('cocos-cli');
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
                authorization_response_iss_parameter_supported: true,
            });
        };
        expect(await resolveEndpoints(env, published)).toEqual({
            authorizationEndpoint: 'https://auth.example.test/oauth2/auth',
            tokenEndpoint: 'https://auth.example.test/oauth2/token',
            issuer: 'https://auth.example.test',
            issuerRequired: true,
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
        // Without metadata the issuer is still the service that is configured; it just need not name itself.
        expect(await resolveEndpoints(env, none)).toEqual({
            authorizationEndpoint: 'https://auth.example.test/authorize',
            tokenEndpoint: 'https://auth.example.test/token',
            issuer: 'https://auth.example.test',
            issuerRequired: false,
        });
        expect(await resolveEndpoints(withToken, none)).toEqual({
            authorizationEndpoint: 'https://auth.example.test/authorize',
            tokenEndpoint: 'https://api.example.test/open/oauth2/token',
            issuer: 'https://auth.example.test',
            issuerRequired: false,
        });

        // An address written with a slash at the end is another issuer than the one without it (RFC 8414 §3.3):
        // metadata for the one is not used for the other, and the configured paths do not double the slash.
        const slash = { COCOS_AUTH_URL: 'https://auth.example.test/' } as NodeJS.ProcessEnv;
        expect(await resolveEndpoints(slash, published)).toEqual({
            authorizationEndpoint: 'https://auth.example.test/authorize',
            tokenEndpoint: 'https://auth.example.test/token',
            issuer: 'https://auth.example.test/',
            issuerRequired: false,
        });
        const publishedWithSlash: typeof fetch = async () => metadataResponse('https://auth.example.test/', {
            authorization_endpoint: 'https://auth.example.test/oauth2/auth',
            token_endpoint: 'https://auth.example.test/oauth2/token',
        });
        expect(await resolveEndpoints(slash, publishedWithSlash)).toMatchObject({
            authorizationEndpoint: 'https://auth.example.test/oauth2/auth',
            issuer: 'https://auth.example.test/',
        });
        expect(await resolveEndpoints(env, publishedWithSlash)).toMatchObject({
            authorizationEndpoint: 'https://auth.example.test/authorize',
            issuer: 'https://auth.example.test',
        });
    });

    it('opens the SUD OAuth page, never the interface behind it, when the address is the login page', async () => {
        const none = withoutMetadata(async () => {
            throw new Error('only metadata is asked for here');
        });
        expect(sudOauthBases('https://qa-auth.sud.tech')).toEqual({
            authorizationBase: 'https://qa-auth.sud.tech/oauth',
            tokenBase: 'https://qa-openpaas-cli.s00.tech/api/open/oauth2',
        });
        expect(await resolveEndpoints({ COCOS_AUTH_URL: 'https://qa-auth.sud.tech' } as NodeJS.ProcessEnv, none)).toEqual({
            authorizationEndpoint: 'https://qa-auth.sud.tech/oauth/authorize',
            tokenEndpoint: 'https://qa-openpaas-cli.s00.tech/api/open/oauth2/token',
            issuer: 'https://qa-auth.sud.tech',
            issuerRequired: false,
        });
        for (const url of ['https://qa-auth.sud.tech/', 'https://qa-auth.sud.tech/oauth', 'https://qa-auth.sud.tech/oauth/', 'https://qa-auth.sud.tech/api/open/oauth2/']) {
            expect(await resolveEndpoints({ COCOS_AUTH_URL: url } as NodeJS.ProcessEnv, none)).toEqual({
                authorizationEndpoint: 'https://qa-auth.sud.tech/oauth/authorize',
                tokenEndpoint: 'https://qa-openpaas-cli.s00.tech/api/open/oauth2/token',
                issuer: 'https://qa-auth.sud.tech',
                issuerRequired: false,
            });
        }
        expect(sudDeploymentIssuer('https://qa-auth.sud.tech/api/open/oauth2/')).toBe('https://qa-auth.sud.tech');
        expect(sudDeploymentIssuer('https://auth.example.test')).toBe('https://auth.example.test');
        expect(await resolveEndpoints({
            COCOS_AUTH_URL: 'https://qa-auth.sud.tech',
            COCOS_TOKEN_URL: 'https://token.example.test/oauth',
        } as NodeJS.ProcessEnv, none)).toMatchObject({
            authorizationEndpoint: 'https://qa-auth.sud.tech/oauth/authorize',
            tokenEndpoint: 'https://token.example.test/oauth/token',
        });
        expect(await resolveEndpoints({} as NodeJS.ProcessEnv, none)).toEqual({
            authorizationEndpoint: 'https://auth.sud.tech/oauth/authorize',
            tokenEndpoint: 'https://auth.sud.tech/api/open/oauth2/token',
            issuer: 'https://auth.sud.tech',
            issuerRequired: false,
        });
        expect(sudOauthBases('https://auth.example.test')).toBeUndefined();
        expect(sudOauthBases('https://qa-auth.sud.tech/login')).toBeUndefined();
    });

    it('opens the SUD login page when metadata advertises the interface behind it, and keeps the published token endpoint', async () => {
        const origin = 'https://qa-auth.sud.tech';
        const published: typeof fetch = async () => metadataResponse(origin, {
            authorization_endpoint: `${origin}/api/open/oauth2/authorize`,
            // Not the host derived from the login host: the published token endpoint is the one used.
            token_endpoint: 'https://published-token.example.test/oauth2/token',
            authorization_response_iss_parameter_supported: true,
        });
        expect(await resolveEndpoints({ COCOS_AUTH_URL: origin } as NodeJS.ProcessEnv, published)).toEqual({
            authorizationEndpoint: `${origin}/oauth/authorize`,
            tokenEndpoint: 'https://published-token.example.test/oauth2/token',
            issuer: origin,
            issuerRequired: true,
        });
        expect(await resolveEndpoints({
            COCOS_AUTH_URL: origin,
            COCOS_TOKEN_URL: 'https://token.example.test/oauth',
        } as NodeJS.ProcessEnv, published)).toMatchObject({
            authorizationEndpoint: `${origin}/oauth/authorize`,
            tokenEndpoint: 'https://token.example.test/oauth/token',
            issuerRequired: true,
        });
    });

    it('discovers origin-scoped metadata for every SUD login-page spelling', async () => {
        const origin = 'https://qa-auth.sud.tech';
        const asked: string[] = [];
        const published: typeof fetch = async (input) => {
            asked.push(String(input));
            return metadataResponse(origin, {
                authorization_endpoint: `${origin}/oauth/authorize`,
                token_endpoint: 'https://qa-openpaas-cli.s00.tech/api/open/oauth2/token',
            });
        };
        for (const url of [origin, `${origin}/oauth`, `${origin}/api/open/oauth2/`]) {
            asked.length = 0;
            expect(await resolveEndpoints({ COCOS_AUTH_URL: url } as NodeJS.ProcessEnv, published)).toEqual({
                authorizationEndpoint: `${origin}/oauth/authorize`,
                tokenEndpoint: 'https://qa-openpaas-cli.s00.tech/api/open/oauth2/token',
                issuer: origin,
                issuerRequired: false,
            });
            expect(asked).toEqual([`${origin}/.well-known/oauth-authorization-server`]);
        }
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
        // A caller that expects no issuer checks none.
        expect((await answer(`code=the-code&iss=${other}`, undefined)).result).toBe('code:the-code');
        // The issuer is compared as written: a slash at the end makes another one.
        expect((await answer(`code=the-code&iss=${encodeURIComponent(`${issuer}/`)}`, { value: issuer, required: false })).result)
            .toBe('The sign-in response came from another service than the one asked. Run cocos auth again.');
    });

    it('refuses a response that repeats a parameter, whichever value comes first', async () => {
        const issuer = 'https://auth.example.test';
        const good = encodeURIComponent(issuer);
        const other = encodeURIComponent('https://secret-credential.example');
        const repeated = 'The sign-in response repeats a parameter. Run cocos auth again.';
        for (const query of [
            `code=the-code&iss=${good}&iss=${other}`,
            `code=the-code&iss=${other}&iss=${good}`,
            `code=the-code&iss=${good}&iss=${good}`,
            `code=the-code&code=another&iss=${good}`,
            `error=access_denied&error=server_error&iss=${good}`,
            `code=the-code&iss=${good}&state=another`,
        ]) {
            for (const expected of [{ value: issuer, required: true }, { value: issuer, required: false }, undefined]) {
                const server = await createLoginCallbackServer('expected', expected);
                try {
                    const waiting = server.waitForCode().then((code) => `code:${code}`, (error: Error) => error.message);
                    const response = await fetch(`${server.redirectUri}?state=expected&${query}`);
                    expect([query, response.status, await waiting]).toEqual([query, 400, repeated]);
                    expect(await response.text()).not.toContain('secret-credential');
                } finally {
                    await server.close();
                }
            }
        }
    });

    it('holds the callback to the configured service when that service publishes no metadata, before any token request', async () => {
        const directory = mkdtempSync(join(tmpdir(), 'cocos-cli-oauth-'));
        const sessionFile = join(directory, 'auth.json');
        const previous = { auth: process.env.COCOS_AUTH_URL, token: process.env.COCOS_TOKEN_URL };
        process.env.COCOS_AUTH_URL = 'https://auth.example.test/oauth';
        delete process.env.COCOS_TOKEN_URL;
        const signIn = async (iss: string | undefined, metadata: Response | 'unreachable') => {
            const tokenRequests: string[] = [];
            const lines: string[] = [];
            const result = await startLogin({
                sessionFile,
                timeoutMs: 5000,
                log: (line) => lines.push(line),
                fetchImpl: async (input) => {
                    if (String(input).includes('/.well-known/')) {
                        if (metadata === 'unreachable') {
                            throw new TypeError('fetch failed');
                        }
                        return metadata.clone();
                    }
                    tokenRequests.push(String(input));
                    return tokenResponse({ access_token: 'secret-access-token', expires_in: 3600 });
                },
                open: (url) => {
                    const authorize = new URL(url);
                    const back = new URL(authorize.searchParams.get('redirect_uri')!);
                    back.searchParams.set('state', authorize.searchParams.get('state')!);
                    back.searchParams.set('code', 'the-code');
                    if (iss !== undefined) {
                        back.searchParams.set('iss', iss);
                    }
                    void fetch(back);
                },
            }).then(() => 'signed in', (error: Error) => error.message);
            return { result, tokenRequests, session: readSession(sessionFile), printed: lines.includes('Signed in.') };
        };
        const another = 'The sign-in response came from another service than the one asked. Run cocos auth again.';
        try {
            for (const metadata of [new Response('not found', { status: 404 }), 'unreachable'] as const) {
                // Another issuer, also one that differs by the slash at the end: refused, and the code is not sent anywhere.
                for (const iss of ['https://other.example.test', 'https://auth.example.test/oauth/', 'https://auth.example.test']) {
                    expect(await signIn(iss, metadata)).toEqual({ result: another, tokenRequests: [], session: undefined, printed: false });
                }
                // A service without metadata may leave `iss` out, and may send its own.
                expect(await signIn(undefined, metadata)).toMatchObject({ result: 'signed in', tokenRequests: ['https://auth.example.test/oauth/token'] });
                rmSync(sessionFile);
                expect(await signIn('https://auth.example.test/oauth', metadata)).toMatchObject({ result: 'signed in', printed: true });
                rmSync(sessionFile);
            }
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

    it('signs in to a local service through its metadata', async () => {
        const directory = mkdtempSync(join(tmpdir(), 'cocos-cli-oauth-service-'));
        const sessionFile = join(directory, 'auth.json');
        const requests: { method: string; path: string; body: URLSearchParams }[] = [];
        let base = '';
        // A small authorization service: metadata and a token endpoint, neither under the default paths.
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
                        authorization_response_iss_parameter_supported: true,
                    });
                } else if (path === '/oauth2/token') {
                    json(200, { token_type: 'Bearer', access_token: 'secret-access-token', refresh_token: 'secret-refresh-token', expires_in: 3600 });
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
                client_id: 'cocos-cli',
            });
            expect(lines.slice(-2, -1)).toEqual(['Signed in.']);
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
});
