import { randomUUID, timingSafeEqual } from 'crypto';
import { spawn } from 'child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { createServer, type Server } from 'http';
import { homedir } from 'os';
import { dirname, join } from 'path';

export const OAUTH_CHANNEL = 'cocos_cli';

export type OAuthEnv = 'dev' | 'fat' | 'prod';

export interface OAuthEndpoints {
    auth: string;
    api: string;
}

export const OAUTH_ENVIRONMENTS: Record<OAuthEnv, OAuthEndpoints> = {
    dev: {
        auth: 'https://dev-auth.sud.tech',
        api: 'https://dev-agent-api.s00.tech',
    },
    fat: {
        auth: 'https://fat-auth.sud.tech',
        api: 'https://fat-agent-api.s00.tech',
    },
    prod: {
        auth: 'https://auth.sud.tech',
        api: 'https://cn-000-agent-api.s01.tech',
    },
};

export interface TokenSession {
    access_token: string;
    refresh_token: string;
    expire_at: number;
    env: OAuthEnv;
}

export function resolveOAuthEnv(value: string | undefined): OAuthEnv {
    if (value === undefined || value === '') {
        return 'prod';
    }
    if (value === 'dev' || value === 'fat' || value === 'prod') {
        return value;
    }
    throw new Error(`Unknown environment "${value}". Use dev, fat, or prod.`);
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
    writeFileSync(file, JSON.stringify(session), { encoding: 'utf8', mode: 0o600 });
    chmodSync(file, 0o600);
}

export function clearSession(file: string): boolean {
    if (!existsSync(file)) {
        return false;
    }
    rmSync(file);
    return true;
}

export function openBrowser(url: string): void {
    if (process.platform === 'darwin') {
        spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
        return;
    }
    if (process.platform === 'win32') {
        spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
        return;
    }
    spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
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
        response.end('<p>Signed in. You can close this page.</p>');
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

export async function exchangeAuthCode(apiBase: string, code: string, fetchImpl: typeof fetch = fetch): Promise<Omit<TokenSession, 'env'>> {
    return requestToken(apiBase, '/api/token/create', {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'x-sud-encrypt-request': '1',
        },
        body: JSON.stringify({ code }),
    }, fetchImpl);
}

export async function refreshAuthToken(apiBase: string, refreshToken: string, fetchImpl: typeof fetch = fetch): Promise<Omit<TokenSession, 'env'>> {
    return requestToken(apiBase, '/api/token/refresh', {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'x-sud-encrypt-request': '1',
            'x-sud-rt': refreshToken,
        },
    }, fetchImpl);
}

export async function fetchIdentityLabel(apiBase: string, accessToken: string, fetchImpl: typeof fetch = fetch): Promise<string | undefined> {
    const response = await fetchImpl(`${trimSlash(apiBase)}/api/user/info`, {
        method: 'GET',
        headers: {
            'x-sud-at': accessToken,
            'x-sud-encrypt-request': '1',
        },
    });
    if (!response.ok) {
        return undefined;
    }
    const body = await readApiBody(response);
    if (body.ret_code !== 0 || !body.data) {
        return undefined;
    }
    for (const key of ['name', 'nick', 'user_name', 'uid', 'user_id']) {
        const value = body.data[key];
        if (typeof value === 'string' && value.trim()) {
            return value.trim();
        }
    }
    return undefined;
}

export async function startLogin(options: {
    env: OAuthEnv;
    sessionFile: string;
    timeoutMs: number;
    open?: (url: string) => void;
    fetchImpl?: typeof fetch;
    log?: (line: string) => void;
}): Promise<void> {
    const log = options.log ?? ((line: string) => console.log(line));
    const endpoints = OAUTH_ENVIRONMENTS[options.env];
    const state = randomUUID();
    const callback = await createLoginCallbackServer(state);
    const codePromise = callback.waitForCode();
    void codePromise.catch(() => undefined);
    const authorizeUrl = buildAuthorizeUrl(endpoints.auth, callback.redirectUri, state);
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
        const tokens = await exchangeAuthCode(endpoints.api, code, options.fetchImpl);
        writeSession(options.sessionFile, { ...tokens, env: options.env });
        log('Signed in.');
        log(`Environment: ${options.env}`);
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

export async function runWhoami(options: {
    sessionFile: string;
    fetchImpl?: typeof fetch;
    log?: (line: string) => void;
    now?: number;
}): Promise<void> {
    const log = options.log ?? ((line: string) => console.log(line));
    const session = readSession(options.sessionFile);
    if (!session) {
        throw new Error('Not signed in.');
    }
    const now = options.now ?? Date.now();
    let current = session;
    if (now >= session.expire_at - 60_000) {
        const endpoints = OAUTH_ENVIRONMENTS[session.env];
        const tokens = await refreshAuthToken(endpoints.api, session.refresh_token, options.fetchImpl);
        current = { ...tokens, env: session.env };
        writeSession(options.sessionFile, current);
    }
    const label = await fetchIdentityLabel(OAUTH_ENVIRONMENTS[current.env].api, current.access_token, options.fetchImpl);
    log('Signed in.');
    if (label) {
        log(`Identity: ${label}`);
    }
    log(`Environment: ${current.env}`);
    log(`Expires: ${new Date(current.expire_at).toISOString()}`);
}

async function requestToken(apiBase: string, path: string, init: RequestInit, fetchImpl: typeof fetch): Promise<Omit<TokenSession, 'env'>> {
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
    return (value.env === 'dev' || value.env === 'fat' || value.env === 'prod')
        && typeof value.access_token === 'string'
        && value.access_token.length > 0
        && typeof value.refresh_token === 'string'
        && value.refresh_token.length > 0
        && typeof value.expire_at === 'number';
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
