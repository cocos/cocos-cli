import { EventEmitter } from 'events';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
    OAUTH_CHANNEL,
    buildAuthorizeUrl,
    clearSession,
    createLoginCallbackServer,
    exchangeAuthCode,
    OAUTH_ENDPOINTS,
    openBrowser,
    readSession,
    resolveApiUrl,
    resolveAuthUrl,
    startLogin,
    windowsBrowserLaunch,
    writeSession,
    type TokenSession,
} from './oauth';

function tokenResponse(data: Record<string, unknown>, status = 200): Response {
    return new Response(JSON.stringify({ ret_code: 0, ret_msg: '成功', data }), { status });
}

/** A token expiry the exchange accepts: token responses that have already expired are rejected. */
const unexpired = () => Date.now() + 60 * 60 * 1000;

describe('oauth login', () => {
    it('hardcodes the authorize channel to cocos_cli', () => {
        const url = new URL(buildAuthorizeUrl(`${OAUTH_ENDPOINTS.auth}/`, 'http://localhost:9/cb', 'state-1'));
        expect(OAUTH_CHANNEL).toBe('cocos_cli');
        expect(url.origin + url.pathname).toBe(`${OAUTH_ENDPOINTS.auth}/authorization`);
        expect(url.searchParams.get('channel')).toBe('cocos_cli');
        expect(url.searchParams.get('redirect_uri')).toBe('http://localhost:9/cb');
        expect(url.searchParams.get('state')).toBe('state-1');
        expect(url.search).not.toContain('pink_ide');
    });

    it('keeps the full authorize URL on the Windows rundll32 opener', () => {
        const url = buildAuthorizeUrl(OAUTH_ENDPOINTS.auth, 'http://localhost:9/cb', 'state-1');
        const launch = windowsBrowserLaunch(url);
        expect(launch.command).toBe('rundll32.exe');
        expect(launch.args).toEqual(['url.dll,FileProtocolHandler', url]);
        expect(launch.args[1]).toContain('&redirect_uri=');
        expect(launch.args[1]).toContain('&state=');
    });

    it('uses COCOS_AUTH_URL when it is set', () => {
        expect(resolveAuthUrl({ COCOS_AUTH_URL: 'https://auth.example.test/' } as NodeJS.ProcessEnv)).toBe('https://auth.example.test');
        expect(resolveAuthUrl({} as NodeJS.ProcessEnv)).toBe(OAUTH_ENDPOINTS.auth);
        expect(() => resolveAuthUrl({ COCOS_AUTH_URL: 'not a url' } as NodeJS.ProcessEnv)).toThrow('COCOS_AUTH_URL');
        expect(resolveApiUrl({ COCOS_API_URL: 'https://api.example.test/' } as NodeJS.ProcessEnv)).toBe('https://api.example.test');
        expect(resolveApiUrl({} as NodeJS.ProcessEnv)).toBe(OAUTH_ENDPOINTS.api);
        expect(resolveApiUrl({ COCOS_API_URL: 'http://127.0.0.1:8080/' } as NodeJS.ProcessEnv)).toBe('http://127.0.0.1:8080');
        expect(() => resolveApiUrl({ COCOS_API_URL: 'http://evil.example/' } as NodeJS.ProcessEnv)).toThrow('https');
    });

    it('rejects a callback whose state does not match and does not claim sign-in success', async () => {
        const server = await createLoginCallbackServer('expected');
        try {
            expect(server.redirectUri).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/cb$/);
            const rejected = await fetch(`${server.redirectUri}?state=other&sud_auth_code=code-1`);
            expect(rejected.status).toBe(400);
            const accepted = fetch(`${server.redirectUri}?state=expected&sud_auth_code=code-1`);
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

    it('validates service URLs before opening the browser', async () => {
        const previous = process.env.COCOS_API_URL;
        process.env.COCOS_API_URL = 'not a url';
        const lines: string[] = [];
        try {
            await expect(startLogin({
                sessionFile: join(tmpdir(), 'unused-auth.json'),
                timeoutMs: 1000,
                log: (line) => lines.push(line),
                open: () => {
                    throw new Error('browser must not open');
                },
            })).rejects.toThrow('COCOS_API_URL');
            expect(lines).toEqual([]);
        } finally {
            if (previous === undefined) {
                delete process.env.COCOS_API_URL;
            } else {
                process.env.COCOS_API_URL = previous;
            }
        }
    });

    it('stores the exchanged session without printing the token', async () => {
        const directory = mkdtempSync(join(tmpdir(), 'cocos-cli-oauth-'));
        const sessionFile = join(directory, 'auth.json');
        const lines: string[] = [];
        const secret = 'secret-access-token';
        try {
            await startLogin({
                sessionFile,
                timeoutMs: 5000,
                log: (line) => lines.push(line),
                fetchImpl: async (input, init) => {
                    expect(String(input)).toBe(`${OAUTH_ENDPOINTS.api}/api/token/create`);
                    expect(init?.method).toBe('POST');
                    expect(init?.redirect).toBe('error');
                    const headers = new Headers(init?.headers);
                    expect(headers.get('x-sud-encrypt-request')).toBe('1');
                    expect(JSON.parse(String(init?.body))).toEqual({ code: 'the-code' });
                    return tokenResponse({
                        access_token: secret,
                        refresh_token: 'secret-refresh-token',
                        expire_at: unexpired(),
                    });
                },
                open: (url) => {
                    const parsed = new URL(url);
                    expect(parsed.searchParams.get('channel')).toBe('cocos_cli');
                    const redirectUri = parsed.searchParams.get('redirect_uri');
                    const state = parsed.searchParams.get('state');
                    void fetch(`${redirectUri}?state=${state}&sud_auth_code=the-code`);
                },
            });
            const saved = JSON.parse(readFileSync(sessionFile, 'utf8')) as TokenSession;
            expect(saved.access_token).toBe(secret);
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
        await expect(exchangeAuthCode('https://auth.example', 'code', fetchImpl)).rejects.toThrow('Token response is incomplete.');
    });

    it('rejects an unusable expire_at before saving a session', async () => {
        const fetchImpl = async () => tokenResponse({
            access_token: 'a',
            refresh_token: 'r',
            expire_at: Number.MAX_VALUE,
        });
        await expect(exchangeAuthCode('https://auth.example', 'code', fetchImpl)).rejects.toThrow('Token response is incomplete.');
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
                    expire_at: Date.now() - 1000,
                }),
                open: (url) => {
                    const parsed = new URL(url);
                    void fetch(`${parsed.searchParams.get('redirect_uri')}?state=${parsed.searchParams.get('state')}&sud_auth_code=the-code`);
                },
            })).rejects.toThrow('Token response has already expired.');
            expect(readSession(sessionFile)).toEqual(previous);
            expect(lines.join('\n')).not.toContain('Signed in.');
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    });

    it('reports a token error by numeric code only, never the server message', async () => {
        const withCode = async () => new Response(JSON.stringify({ ret_code: 40101, ret_msg: 'rejected secret-credential' }), { status: 200 });
        const failure = await exchangeAuthCode('https://auth.example', 'code', withCode).then(() => undefined, (error: Error) => error);
        expect(failure?.message).toBe('Token request failed (code 40101).');

        const withText = async () => new Response(JSON.stringify({ ret_code: 'secret-credential', ret_msg: 'secret-credential' }), { status: 200 });
        const opaque = await exchangeAuthCode('https://auth.example', 'code', withText).then(() => undefined, (error: Error) => error);
        expect(opaque?.message).toBe('Token request failed.');
    });

    it('turns malformed token JSON into a fixed message', async () => {
        const fetchImpl = async () => new Response('not-json {"access_token":"leak"}', { status: 200 });
        await expect(exchangeAuthCode('https://auth.example', 'code', fetchImpl)).rejects.toThrow('Token response is not valid JSON.');
        try {
            await exchangeAuthCode('https://auth.example', 'code', fetchImpl);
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
        await expect(exchangeAuthCode('https://auth.example', 'code', fetchImpl as typeof fetch, 20))
            .rejects.toThrow('Token request timed out.');
    });

    it('rejects token exchange redirects so the code is not forwarded', async () => {
        const fetchImpl = async (_input: RequestInfo | URL, init?: RequestInit) => {
            expect(init?.redirect).toBe('error');
            throw new TypeError('unexpected redirect');
        };
        await expect(exchangeAuthCode('https://auth.example', 'code', fetchImpl as typeof fetch))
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
                    expect(JSON.parse(String(init?.body))).toEqual({ code: 'manual-code' });
                    return tokenResponse({
                        access_token: 'manual-access',
                        refresh_token: 'manual-refresh',
                        expire_at: unexpired(),
                    });
                },
            });
            await new Promise<void>((resolve) => {
                const tick = () => {
                    if (lines.some((line) => line.includes('/authorization?'))) {
                        resolve();
                        return;
                    }
                    setImmediate(tick);
                };
                tick();
            });
            expect(lines.join('\n')).toContain('Could not open a browser:');
            expect(lines.join('\n')).toContain('Open the URL above in a browser to finish signing in.');
            const authorizeLine = lines.find((line) => line.includes('/authorization?'))!;
            const parsed = new URL(authorizeLine);
            const redirectUri = parsed.searchParams.get('redirect_uri')!;
            const state = parsed.searchParams.get('state')!;
            await fetch(`${redirectUri}?state=${state}&sud_auth_code=manual-code`);
            await login;
            expect(JSON.parse(readFileSync(sessionFile, 'utf8')).access_token).toBe('manual-access');
            expect(lines.join('\n')).toContain('Signed in.');
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    });
});

