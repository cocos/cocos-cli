import { randomUUID, timingSafeEqual } from 'crypto';
import { spawn, type ChildProcess, type SpawnOptions } from 'child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'fs';
import { createServer, type Server } from 'http';
import { homedir } from 'os';
import { dirname, join } from 'path';

type SpawnFn = (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess;

export const OAUTH_CHANNEL = 'cocos_cli';

/** Separate from the browser-callback timeout: covers the token HTTP round-trip and body read. */
export const TOKEN_EXCHANGE_TIMEOUT_MS = 30_000;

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

export function writeSession(file: string, session: TokenSession): void {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    // Write beside the target and rename only after success so a failed write cannot truncate the previous session.
    const temp = join(dirname(file), `.auth-${process.pid}-${randomUUID()}.tmp`);
    try {
        writeFileSync(temp, JSON.stringify(session), { encoding: 'utf8', mode: 0o600 });
        chmodSync(temp, 0o600);
        // The rename carries the temp file's mode over and is the last step that can fail:
        // once the new session is in place nothing can turn the login into an error.
        renameSync(temp, file);
    } catch (error) {
        try {
            unlinkSync(temp);
        } catch {
            // Best-effort cleanup of a partial temp file.
        }
        throw error;
    }
}

export function clearSession(file: string): boolean {
    if (!existsSync(file)) {
        return false;
    }
    rmSync(file);
    return true;
}

/**
 * Same shell-free Windows opener as Web preview (`rundll32` + FileProtocolHandler).
 * Avoids `cmd /c start`, which treats `&` in the authorize query as a command separator.
 */
export function windowsBrowserLaunch(url: string): { command: string; args: string[] } {
    return {
        command: 'rundll32.exe',
        args: ['url.dll,FileProtocolHandler', url],
    };
}

/**
 * Launch the system browser. Spawn failures (missing xdg-open, etc.) arrive on the
 * child `error` event, not as a synchronous throw — attach onError so login can
 * continue with the printed URL for manual sign-in.
 */
export function openBrowser(
    url: string,
    onError?: (error: Error) => void,
    spawnImpl: SpawnFn = spawn,
): void {
    const options: SpawnOptions = { detached: true, stdio: 'ignore' };
    let child: ChildProcess;
    if (process.platform === 'darwin') {
        child = spawnImpl('open', [url], options);
    } else if (process.platform === 'win32') {
        const launch = windowsBrowserLaunch(url);
        child = spawnImpl(launch.command, launch.args, { ...options, windowsHide: true });
    } else {
        child = spawnImpl('xdg-open', [url], options);
    }
    child.on('error', (error) => {
        onError?.(error instanceof Error ? error : new Error(String(error)));
    });
    child.unref();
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
        // Code receipt only — token exchange and session write happen in the CLI after this.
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
        // Advertise the address we bound (RFC 8252 §8.3): localhost may resolve to ::1 only.
        redirectUri: `http://127.0.0.1:${address.port}/cb`,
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

export async function exchangeAuthCode(
    apiBase: string,
    code: string,
    fetchImpl: typeof fetch = fetch,
    timeoutMs: number = TOKEN_EXCHANGE_TIMEOUT_MS,
): Promise<TokenSession> {
    return requestToken(apiBase, '/api/token/create', {
        method: 'POST',
        redirect: 'error',
        headers: {
            'Content-Type': 'application/json',
            'x-sud-encrypt-request': '1',
        },
        body: JSON.stringify({ code }),
    }, fetchImpl, timeoutMs);
}

export async function startLogin(options: {
    sessionFile: string;
    timeoutMs: number;
    open?: (url: string) => void;
    fetchImpl?: typeof fetch;
    log?: (line: string) => void;
    tokenTimeoutMs?: number;
}): Promise<void> {
    const log = options.log ?? ((line: string) => console.log(line));
    // Fail on bad COCOS_* URLs before opening a browser or accepting a callback.
    const authBase = resolveAuthUrl();
    const apiBase = resolveApiUrl();
    const state = randomUUID();
    const callback = await createLoginCallbackServer(state);
    const codePromise = callback.waitForCode();
    void codePromise.catch(() => undefined);
    const authorizeUrl = buildAuthorizeUrl(authBase, callback.redirectUri, state);
    log('Opening the browser to sign in.');
    log(authorizeUrl);
    const reportBrowserError = (error: unknown) => {
        log(`Could not open a browser: ${error instanceof Error ? error.message : String(error)}`);
        log('Open the URL above in a browser to finish signing in.');
    };
    try {
        if (options.open) {
            options.open(authorizeUrl);
        } else {
            openBrowser(authorizeUrl, reportBrowserError);
        }
    } catch (error) {
        reportBrowserError(error);
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        const code = await Promise.race([
            codePromise,
            new Promise<string>((_, reject) => {
                timer = setTimeout(() => reject(new Error('Login timed out. Run cocos login again.')), options.timeoutMs);
            }),
        ]);
        const tokens = await exchangeAuthCode(apiBase, code, options.fetchImpl, options.tokenTimeoutMs ?? TOKEN_EXCHANGE_TIMEOUT_MS);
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

async function requestToken(
    apiBase: string,
    path: string,
    init: RequestInit,
    fetchImpl: typeof fetch,
    timeoutMs: number = TOKEN_EXCHANGE_TIMEOUT_MS,
): Promise<TokenSession> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response: Response;
    try {
        try {
            response = await fetchImpl(`${trimSlash(apiBase)}${path}`, {
                ...init,
                redirect: 'error',
                signal: controller.signal,
            });
        } catch (error) {
            if (controller.signal.aborted || isAbortError(error)) {
                throw new Error('Token request timed out.');
            }
            const message = error instanceof Error ? error.message : String(error);
            if (/redirect/i.test(message)) {
                throw new Error('Token request failed: unexpected redirect.');
            }
            throw error;
        }
        if (response.redirected || (response.status >= 300 && response.status < 400)) {
            throw new Error('Token request failed: unexpected redirect.');
        }
        if (!response.ok) {
            throw new Error(`Token request failed: HTTP ${response.status}`);
        }
        let body: { ret_code?: number; ret_msg?: string; data?: Record<string, unknown> };
        try {
            body = await readApiBody(response);
        } catch (error) {
            if (controller.signal.aborted || isAbortError(error)) {
                throw new Error('Token request timed out.');
            }
            throw error;
        }
        if (body.ret_code !== 0 || !body.data) {
            // The server's message is not printed: only a numeric code can reach the terminal.
            const code = Number.isSafeInteger(body.ret_code) ? ` (code ${body.ret_code})` : '';
            throw new Error(`Token request failed${code}.`);
        }
        const accessToken = body.data.access_token;
        const refreshToken = body.data.refresh_token;
        const expireAt = body.data.expire_at;
        if (typeof accessToken !== 'string' || !accessToken || typeof refreshToken !== 'string' || !refreshToken || !isValidExpireAt(expireAt)) {
            throw new Error('Token response is incomplete.');
        }
        if (expireAt <= Date.now()) {
            throw new Error('Token response has already expired.');
        }
        return {
            access_token: accessToken,
            refresh_token: refreshToken,
            expire_at: expireAt,
        };
    } finally {
        clearTimeout(timer);
    }
}

async function readApiBody(response: Response): Promise<{ ret_code?: number; ret_msg?: string; data?: Record<string, unknown> }> {
    // Parse ourselves so Node's JSON errors (which may embed response text / credentials) never reach the terminal.
    let text: string;
    try {
        text = await response.text();
    } catch (error) {
        if (isAbortError(error)) {
            throw error;
        }
        throw new Error('Token response could not be read.');
    }
    try {
        return JSON.parse(text) as { ret_code?: number; ret_msg?: string; data?: Record<string, unknown> };
    } catch {
        throw new Error('Token response is not valid JSON.');
    }
}

function isValidExpireAt(value: unknown): value is number {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
        return false;
    }
    const date = new Date(value);
    return !Number.isNaN(date.getTime());
}

function isAbortError(error: unknown): boolean {
    return error instanceof Error && (error.name === 'AbortError' || /aborted/i.test(error.message));
}

function isTokenSession(value: Partial<TokenSession>): value is TokenSession {
    return typeof value.access_token === 'string'
        && value.access_token.length > 0
        && typeof value.refresh_token === 'string'
        && value.refresh_token.length > 0
        && isValidExpireAt(value.expire_at);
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
    if (url.protocol === 'https:') {
        return trimmed.replace(/\/$/, '');
    }
    if (url.protocol === 'http:' && isLoopbackHost(url.hostname)) {
        return trimmed.replace(/\/$/, '');
    }
    throw new Error(`${name} must use https (http is only allowed for loopback).`);
}

function isLoopbackHost(hostname: string): boolean {
    const host = hostname.toLowerCase();
    return host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1';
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
