import { randomUUID, timingSafeEqual } from 'crypto';
import { spawn, spawnSync } from 'child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { createServer, type Server } from 'http';
import { homedir } from 'os';
import { dirname, join } from 'path';

export const OAUTH_CHANNEL = 'cocos_cli';

export const OAUTH_ENDPOINTS = {
    auth: 'https://auth.sud.tech',
    api: 'https://cn-000-agent-api.s01.tech',
};

export function resolveAuthUrl(env: NodeJS.ProcessEnv = process.env): string {
    return readServiceUrl(env.COCOS_AUTH_URL, OAUTH_ENDPOINTS.auth, 'COCOS_AUTH_URL');
}

export function resolveApiUrl(env: NodeJS.ProcessEnv = process.env): string {
    return readServiceUrl(env.COCOS_API_URL, OAUTH_ENDPOINTS.api, 'COCOS_API_URL');
}

export interface TokenSession {
    access_token: string;
    refresh_token: string;
    expire_at: number;
}

export function defaultSessionFile(): string {
    return join(homedir(), '.cocos-cli', 'auth.json');
}

export function buildAuthorizeUrl(authBase: string, redirectUri: string, state: string): string {
    const url = new URL('/authorization', authBase.replace(/\/$/, ''));
    url.searchParams.set('channel', OAUTH_CHANNEL);
    url.searchParams.set('redirect_uri', redirectUri);
    url.searchParams.set('state', state);
    return url.toString();
}

export function readSession(file: string): TokenSession | undefined {
    if (!existsSync(file)) {
        return undefined;
    }
    try {
        const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<TokenSession>;
        if (!isTokenSession(parsed)) {
            return undefined;
        }
        return parsed;
    } catch {
        return undefined;
    }
}

export function loginPlatformError(platform: NodeJS.Platform = process.platform): string | undefined {
    if (platform === 'linux') {
        return 'cocos login does not support Linux yet.';
    }
    return undefined;
}

/** icacls arguments that drop inherited entries and leave only this account. */
export function windowsAclArguments(target: string, account: string, directory: boolean): string[] {
    const rights = directory ? '(OI)(CI)(M)' : '(M)';
    return [target, '/inheritance:r', '/grant:r', `${account}:${rights}`];
}

export function writeSession(file: string, session: TokenSession): void {
    const unsupported = loginPlatformError();
    if (unsupported) {
        throw new Error(unsupported);
    }
    const directory = dirname(file);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    if (process.platform === 'win32') {
        restrictToCurrentUser(directory, true);
    } else {
        chmodSync(directory, 0o700);
    }
    writeFileSync(file, JSON.stringify(session), { encoding: 'utf8', mode: 0o600 });
    if (process.platform === 'win32') {
        try {
            restrictToCurrentUser(file, false);
        } catch (error) {
            rmSync(file, { force: true });
            throw error;
        }
        return;
    }
    chmodSync(file, 0o600);
}

export function clearSession(file: string): boolean {
    if (!existsSync(file)) {
        return false;
    }
    rmSync(file);
    return true;
}

/**
 * cmd.exe strips quotes and then treats & as a command separator.
 * Pass the title and URL already quoted, and keep Node from quoting again.
 */
export function windowsBrowserLaunch(url: string): { command: string; args: string[]; windowsVerbatimArguments: true } {
    const quotedUrl = `"${url.replace(/"/g, '%22')}"`;
    return {
        command: 'cmd.exe',
        args: ['/c', 'start', '""', quotedUrl],
        windowsVerbatimArguments: true,
    };
}

export function openBrowser(url: string): void {
    if (process.platform === 'darwin') {
        spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
        return;
    }
    if (process.platform === 'win32') {
        const launch = windowsBrowserLaunch(url);
        spawn(launch.command, launch.args, {
            detached: true,
            stdio: 'ignore',
            windowsHide: true,
            windowsVerbatimArguments: launch.windowsVerbatimArguments,
        }).unref();
        return;
    }
    const unsupported = loginPlatformError();
    throw new Error(unsupported ?? `Cannot open a browser on ${process.platform}.`);
}

interface LoginServer {
    redirectUri: string;
    waitForCode(): Promise<string>;
    close(): Promise<void>;
}

export async function createLoginCallbackServer(expectedState: string): Promise<LoginServer> {
    const pending = createDeferred<string>();
    let settled = false;
    const server = createServer((request, response) => {
        const url = new URL(request.url || '/', 'http://127.0.0.1');
        if (url.pathname !== '/cb') {
            response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
            response.end('not found');
            return;
        }
        const code = url.searchParams.get('sud_auth_code') || '';
        const state = url.searchParams.get('state') || '';
        if (!code || !safeEqual(state, expectedState)) {
            response.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
            response.end('<p>Login callback was rejected. Return to the CLI and try again.</p>');
            return;
        }
        response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        response.end('<p>Authorization received. Return to the terminal for the login result.</p>');
        if (!settled) {
            settled = true;
            pending.resolve(code);
        }
    });
    await listen(server);
    const address = server.address();
    if (!address || typeof address === 'string') {
        server.close();
        throw new Error('Failed to bind the local login callback.');
    }
    return {
        redirectUri: `http://localhost:${address.port}/cb`,
        waitForCode: () => pending.promise,
        close: () => new Promise((resolve, reject) => {
            server.close((error) => {
                if (!settled) {
                    settled = true;
                    pending.reject(new Error('Login callback closed.'));
                }
                if (error) {
                    reject(error);
                    return;
                }
                resolve();
            });
        }),
    };
}

export async function exchangeAuthCode(apiBase: string, code: string, fetchImpl: typeof fetch = fetch): Promise<TokenSession> {
    return requestToken(apiBase, '/api/token/create', {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'x-sud-encrypt-request': '1',
        },
        body: JSON.stringify({ code }),
    }, fetchImpl);
}

export async function startLogin(options: {
    sessionFile: string;
    timeoutMs: number;
    open?: (url: string) => void;
    fetchImpl?: typeof fetch;
    log?: (line: string) => void;
}): Promise<void> {
    const unsupported = loginPlatformError();
    if (unsupported) {
        throw new Error(unsupported);
    }
    const log = options.log ?? ((line: string) => console.log(line));
    const state = randomUUID();
    const callback = await createLoginCallbackServer(state);
    const codePromise = callback.waitForCode();
    void codePromise.catch(() => undefined);
    const authorizeUrl = buildAuthorizeUrl(resolveAuthUrl(), callback.redirectUri, state);
    log('Opening the browser to sign in.');
    log(authorizeUrl);
    try {
        (options.open ?? openBrowser)(authorizeUrl);
    } catch (error) {
        log(`Could not open a browser: ${error instanceof Error ? error.message : String(error)}`);
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        const code = await Promise.race([
            codePromise,
            new Promise<string>((_, reject) => {
                timer = setTimeout(() => reject(new Error('Login timed out. Run cocos login again.')), options.timeoutMs);
            }),
        ]);
        const tokens = await exchangeAuthCode(resolveApiUrl(), code, options.fetchImpl);
        writeSession(options.sessionFile, tokens);
        log('Signed in.');
        log(`Expires: ${new Date(tokens.expire_at).toISOString()}`);
    } finally {
        if (timer) {
            clearTimeout(timer);
        }
        await callback.close();
    }
}

export function runLogout(sessionFile: string, log: (line: string) => void = console.log): void {
    if (clearSession(sessionFile)) {
        log('Signed out.');
        return;
    }
    log('Not signed in.');
}

async function requestToken(apiBase: string, path: string, init: RequestInit, fetchImpl: typeof fetch): Promise<TokenSession> {
    const response = await fetchImpl(`${trimSlash(apiBase)}${path}`, init);
    if (!response.ok) {
        throw new Error(`Token request failed: HTTP ${response.status}`);
    }
    const body = await readApiBody(response);
    if (body.ret_code !== 0 || !body.data) {
        throw new Error(`Token request failed: ${body.ret_msg || body.ret_code}`);
    }
    const accessToken = body.data.access_token;
    const refreshToken = body.data.refresh_token;
    const expireAt = body.data.expire_at;
    if (typeof accessToken !== 'string' || !accessToken || typeof refreshToken !== 'string' || !refreshToken || typeof expireAt !== 'number') {
        throw new Error('Token response is incomplete.');
    }
    return {
        access_token: accessToken,
        refresh_token: refreshToken,
        expire_at: expireAt,
    };
}

async function readApiBody(response: Response): Promise<{ ret_code?: number; ret_msg?: string; data?: Record<string, unknown> }> {
    const body = await response.json() as { ret_code?: number; ret_msg?: string; data?: Record<string, unknown> };
    return body;
}

function isTokenSession(value: Partial<TokenSession>): value is TokenSession {
    return typeof value.access_token === 'string'
        && value.access_token.length > 0
        && typeof value.refresh_token === 'string'
        && value.refresh_token.length > 0
        && typeof value.expire_at === 'number';
}

function readServiceUrl(value: string | undefined, fallback: string, name: string): string {
    const trimmed = value?.trim();
    if (!trimmed) {
        return fallback;
    }
    let url: URL;
    try {
        url = new URL(trimmed);
    } catch {
        throw new Error(`${name} is not a valid URL.`);
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
        throw new Error(`${name} must use http or https.`);
    }
    return trimmed.replace(/\/$/, '');
}

function restrictToCurrentUser(target: string, directory: boolean): void {
    const whoami = spawnSync('whoami', [], { encoding: 'utf8', windowsHide: true });
    const account = whoami.stdout.trim();
    if (whoami.status !== 0 || !account) {
        throw new Error('Could not determine the Windows account for the session file.');
    }
    const result = spawnSync('icacls', windowsAclArguments(target, account, directory), {
        encoding: 'utf8',
        windowsHide: true,
    });
    if (result.status !== 0) {
        const detail = (result.stderr || result.stdout || '').trim();
        throw new Error(detail ? `Could not restrict access to ${target}: ${detail}` : `Could not restrict access to ${target}.`);
    }
}

function trimSlash(value: string): string {
    return value.replace(/\/$/, '');
}

function safeEqual(left: string, right: string): boolean {
    const leftBuffer = Buffer.from(left);
    const rightBuffer = Buffer.from(right);
    if (leftBuffer.length !== rightBuffer.length) {
        return false;
    }
    return timingSafeEqual(leftBuffer, rightBuffer);
}

function listen(server: Server): Promise<void> {
    return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
            server.removeListener('error', reject);
            resolve();
        });
    });
}

function createDeferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: Error) => void } {
    let resolve: (value: T) => void = () => undefined;
    let reject: (error: Error) => void = () => undefined;
    const promise = new Promise<T>((resolvePromise, rejectPromise) => {
        resolve = resolvePromise;
        reject = rejectPromise;
    });
    return { promise, resolve, reject };
}
