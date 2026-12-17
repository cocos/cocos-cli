import { EventEmitter } from 'events';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
    OAUTH_CLIENT_ID,
    buildAuthorizeUrl,
    clearSession,
    codeChallenge,
    createLoginCallbackServer,
    createPkcePair,
    exchangeAuthCode,
    OAUTH_ENDPOINTS,
    openBrowser,
    readSession,
    resolveAuthUrl,
    resolveTokenUrl,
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

/** A saved session that has not expired. */
const unexpired = () => Date.now() + 60 * 60 * 1000;

/** RFC 7636 Appendix B. */
const RFC_VERIFIER = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
const RFC_CHALLENGE = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';

const grant: AuthCodeGrant = { code: 'code', redirectUri: 'http://127.0.0.1:9/cb', codeVerifier: RFC_VERIFIER };

describe('oauth login', () => {
    it('sends a standard authorization request with an S256 challenge', () => {
        const url = new URL(buildAuthorizeUrl(`${OAUTH_ENDPOINTS.auth}/`, 'http://127.0.0.1:9/cb', 'state-1', RFC_CHALLENGE));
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
        const url = buildAuthorizeUrl(OAUTH_ENDPOINTS.auth, 'http://127.0.0.1:9/cb', 'state-1', RFC_CHALLENGE);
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
            expect((await waiting)?.message).toBe('Sign-in was not completed (access_denied). Run cocos login again.');
        } finally {
            await server.close();
        }

        const other = await createLoginCallbackServer('expected');
        try {
            const waiting = other.waitForCode().then(() => undefined, (error: Error) => error);
            await fetch(`${other.redirectUri}?state=expected&error=${encodeURIComponent('secret credential 1')}`);
            expect((await waiting)?.message).toBe('Sign-in was not completed. Run cocos login again.');
        } finally {
            await other.close();
        }

        // A value with the shape of an error code that is not one of the OAuth error codes is not printed either.
        const unknown = await createLoginCallbackServer('expected');
        try {
            const waiting = unknown.waitForCode().then(() => undefined, (error: Error) => error);
            await fetch(`${unknown.redirectUri}?state=expected&error=secret_credential`);
            expect((await waiting)?.message).toBe('Sign-in was not completed. Run cocos login again.');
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
                fetchImpl: async (input) => {
                    requested.push(String(input));
                    // No refresh token: the service may grant this client an access token only.
                    return tokenResponse({ access_token: 'secret-access-token', expires_in: 3600 });
                },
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
                fetchImpl: async (input, init) => {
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
                },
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

    it('writes and clears a session file', () => {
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
            expect(clearSession(sessionFile)).toBe(true);
            expect(readSession(sessionFile)).toBeUndefined();
            expect(clearSession(sessionFile)).toBe(false);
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
                fetchImpl: async () => tokenResponse({
                    access_token: 'expired-access',
                    refresh_token: 'expired-refresh',
                    expires_in: 0,
                }),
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
                fetchImpl: async (_input, init) => {
                    expect(init?.redirect).toBe('error');
                    expect(new URLSearchParams(String(init?.body)).get('code')).toBe('manual-code');
                    return tokenResponse({
                        access_token: 'manual-access',
                        refresh_token: 'manual-refresh',
                        expires_in: 3600,
                    });
                },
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

