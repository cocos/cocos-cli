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
    loginPlatformError,
    readSession,
    resolveApiUrl,
    resolveAuthUrl,
    startLogin,
    windowsAclArguments,
    windowsBrowserLaunch,
    writeSession,
    type TokenSession,
} from './oauth';

function tokenResponse(data: Record<string, unknown>, status = 200): Response {
    return new Response(JSON.stringify({ ret_code: 0, ret_msg: '成功', data }), { status });
}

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

    it('quotes the windows authorize URL so cmd keeps the query', () => {
        const url = buildAuthorizeUrl(OAUTH_ENDPOINTS.auth, 'http://localhost:9/cb', 'state-1');
        const launch = windowsBrowserLaunch(url);
        expect(launch.command).toBe('cmd.exe');
        expect(launch.windowsVerbatimArguments).toBe(true);
        expect(launch.args).toEqual(['/c', 'start', '""', `"${url}"`]);
        expect(launch.args[3]).toContain('&redirect_uri=');
        expect(launch.args[3]).toContain('&state=');
    });

    it('refuses Linux and locks a Windows session to the current account', () => {
        expect(loginPlatformError('linux')).toBe('cocos login does not support Linux yet.');
        expect(loginPlatformError('darwin')).toBeUndefined();
        expect(loginPlatformError('win32')).toBeUndefined();
        expect(windowsAclArguments('C:\\Users\\me\\.cocos-cli', 'DESKTOP\\me', true)).toEqual([
            'C:\\Users\\me\\.cocos-cli',
            '/inheritance:r',
            '/grant:r',
            'DESKTOP\\me:(OI)(CI)(M)',
        ]);
        expect(windowsAclArguments('C:\\Users\\me\\.cocos-cli\\auth.json', 'DESKTOP\\me', false)).toEqual([
            'C:\\Users\\me\\.cocos-cli\\auth.json',
            '/inheritance:r',
            '/grant:r',
            'DESKTOP\\me:(M)',
        ]);
    });

    it('uses COCOS_AUTH_URL when it is set', () => {
        expect(resolveAuthUrl({ COCOS_AUTH_URL: 'https://auth.example.test/' } as NodeJS.ProcessEnv)).toBe('https://auth.example.test');
        expect(resolveAuthUrl({} as NodeJS.ProcessEnv)).toBe(OAUTH_ENDPOINTS.auth);
        expect(() => resolveAuthUrl({ COCOS_AUTH_URL: 'not a url' } as NodeJS.ProcessEnv)).toThrow('COCOS_AUTH_URL');
        expect(resolveApiUrl({ COCOS_API_URL: 'https://api.example.test/' } as NodeJS.ProcessEnv)).toBe('https://api.example.test');
        expect(resolveApiUrl({} as NodeJS.ProcessEnv)).toBe(OAUTH_ENDPOINTS.api);
    });

    it('rejects a callback whose state does not match', async () => {
        const server = await createLoginCallbackServer('expected');
        try {
            const rejected = await fetch(`${server.redirectUri}?state=other&sud_auth_code=code-1`);
            expect(rejected.status).toBe(400);
            const accepted = fetch(`${server.redirectUri}?state=expected&sud_auth_code=code-1`);
            await expect(server.waitForCode()).resolves.toBe('code-1');
            const acceptedResponse = await accepted;
            expect(acceptedResponse.status).toBe(200);
            const body = await acceptedResponse.text();
            expect(body).toContain('Authorization received');
            expect(body).not.toContain('Signed in');
        } finally {
            await server.close();
        }
    });

    it('stores the exchanged session without printing the token', async () => {
        if (process.platform === 'linux') {
            await expect(startLogin({
                sessionFile: join(tmpdir(), 'unused-auth.json'),
                timeoutMs: 1000,
                open: () => undefined,
            })).rejects.toThrow('cocos login does not support Linux yet.');
            return;
        }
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
                    const headers = new Headers(init?.headers);
                    expect(headers.get('x-sud-encrypt-request')).toBe('1');
                    expect(JSON.parse(String(init?.body))).toEqual({ code: 'the-code' });
                    return tokenResponse({
                        access_token: secret,
                        refresh_token: 'secret-refresh-token',
                        expire_at: 1_796_631_027_148,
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
            if (process.platform === 'darwin') {
                expect(statSync(sessionFile).mode & 0o777).toBe(0o600);
                expect(statSync(directory).mode & 0o777).toBe(0o700);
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
        try {
            if (process.platform === 'linux') {
                expect(() => writeSession(sessionFile, session)).toThrow('cocos login does not support Linux yet.');
                return;
            }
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
});
