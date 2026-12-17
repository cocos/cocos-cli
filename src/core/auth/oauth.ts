import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'crypto';
import { spawn, type ChildProcess, type SpawnOptions } from 'child_process';
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'fs';
import { createServer, type Server } from 'http';
import { homedir } from 'os';
import { dirname, join } from 'path';
import { discoverMetadata, METADATA_TIMEOUT_MS } from './metadata';
import { isServiceUrl, readServiceUrl } from './service-url';

type SpawnFn = (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess;

/**
 * Sign-in is the OAuth 2.0 authorization code grant for a public native client:
 * a loopback redirect (RFC 8252 §7.3) and S256 PKCE (RFC 7636) on every attempt.
 *
 * Run against the authorization service's test deployment on 2026-12-17, with COCOS_AUTH_URL and
 * COCOS_TOKEN_URL naming it: a sign-in with the registered client id below, and the service's refusal of
 * an authorization request without a challenge and of a token request whose verifier is missing or wrong.
 *
 * 待确认 / TO CONFIRM: the default service address and the endpoint paths below come from the examples of
 * the service's protocol. No production deployment answers under them yet. Until one does, `cocos auth`
 * needs COCOS_AUTH_URL, and COCOS_TOKEN_URL where the token endpoint is on another host.
 *
 * A service that publishes its metadata (RFC 8414) is taken at its word instead of the paths below: its
 * endpoints, its issuer, which the callback is then checked against (RFC 9207), and where to revoke a login.
 */
export const OAUTH_CLIENT_ID = 'cocos-cli';

/** Where the endpoints are when the service publishes no metadata. */
export const OAUTH_PATHS = {
    authorize: '/authorize',
    token: '/token',
};

/** Separate from the browser-callback timeout: covers the token HTTP round-trip and body read. */
export const TOKEN_EXCHANGE_TIMEOUT_MS = 30_000;

/** Signing out does not wait on the service for longer than this. */
export const REVOCATION_TIMEOUT_MS = 10_000;

export const OAUTH_ENDPOINTS = {
    auth: 'https://auth.sud.tech',
};

export function resolveAuthUrl(env: NodeJS.ProcessEnv = process.env): string {
    return readServiceUrl(env.COCOS_AUTH_URL, OAUTH_ENDPOINTS.auth, 'COCOS_AUTH_URL');
}

/**
 * The address the token endpoint sits under. It is the authorization address unless COCOS_TOKEN_URL names
 * another one: a deployment may serve the sign-in page and the token endpoint from different hosts.
 */
export function resolveTokenUrl(env: NodeJS.ProcessEnv = process.env): string {
    return readServiceUrl(env.COCOS_TOKEN_URL, resolveAuthUrl(env), 'COCOS_TOKEN_URL');
}

/** What one sign-in talks to. */
export interface AuthEndpoints {
    authorizationEndpoint: string;
    tokenEndpoint: string;
    /** Known from the service's metadata only. The callback has to come from this issuer. */
    issuer?: string;
    /** The service says every authorization response names its issuer, so one that does not is refused. */
    issuerRequired: boolean;
    /** Known from the service's metadata only. */
    revocationEndpoint?: string;
}

/**
 * The endpoints of the service the environment names: from its metadata when it publishes one, otherwise
 * the configured paths. COCOS_TOKEN_URL, when set, decides the token endpoint either way.
 */
export async function resolveEndpoints(
    env: NodeJS.ProcessEnv = process.env,
    fetchImpl: typeof fetch = fetch,
    timeoutMs: number = METADATA_TIMEOUT_MS,
): Promise<AuthEndpoints> {
    // Both addresses are checked before anything is asked of the network.
    const authBase = resolveAuthUrl(env);
    const tokenBase = resolveTokenUrl(env);
    const tokenEndpoint = `${tokenBase}${OAUTH_PATHS.token}`;
    const metadata = await discoverMetadata(authBase, fetchImpl, timeoutMs);
    if (!metadata) {
        return { authorizationEndpoint: `${authBase}${OAUTH_PATHS.authorize}`, tokenEndpoint, issuerRequired: false };
    }
    return {
        authorizationEndpoint: metadata.authorizationEndpoint,
        tokenEndpoint: env.COCOS_TOKEN_URL?.trim() ? tokenEndpoint : metadata.tokenEndpoint,
        issuer: metadata.issuer,
        issuerRequired: metadata.issOnAuthorizationResponse,
        ...(metadata.revocationEndpoint ? { revocationEndpoint: metadata.revocationEndpoint } : {}),
    };
}

export interface TokenSession {
    access_token: string;
    /** Present when the authorization service grants this client refresh. */
    refresh_token?: string;
    /** Unix milliseconds, computed from the token response's `expires_in` when it arrives. */
    expire_at: number;
    /** Where the service that issued this session revokes it, when its metadata says so. */
    revocation_endpoint?: string;
}

export interface PkcePair {
    verifier: string;
    challenge: string;
}

/** RFC 7636 §4.2: BASE64URL(SHA256(code_verifier)), without padding. */
export function codeChallenge(verifier: string): string {
    return createHash('sha256').update(verifier, 'ascii').digest('base64url');
}

/** A fresh verifier per login attempt: 32 random bytes, 43 unreserved characters (RFC 7636 §4.1). */
export function createPkcePair(): PkcePair {
    const verifier = randomBytes(32).toString('base64url');
    return { verifier, challenge: codeChallenge(verifier) };
}

export function defaultSessionFile(): string {
    return join(homedir(), '.cocos-cli', 'auth.json');
}

export function buildAuthorizeUrl(authorizationEndpoint: string, redirectUri: string, state: string, challenge: string): string {
    const url = new URL(authorizationEndpoint);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('client_id', OAUTH_CLIENT_ID);
    url.searchParams.set('redirect_uri', redirectUri);
    url.searchParams.set('state', state);
    url.searchParams.set('code_challenge', challenge);
    url.searchParams.set('code_challenge_method', 'S256');
    return url.toString();
}

/** What the session file holds: the session, and the sign-out mark that was there when its sign-in began. */
type StoredSession = TokenSession & { signed_out?: string };

/**
 * Every sign-out writes a new mark into this file, next to the session, before it removes the session.
 * A session counts only when it names the mark that is there now. So a sign-in that began before a sign-out
 * cannot leave a session behind it, in whatever order the two processes touch the files:
 * what it writes names the mark from before the sign-out, and no reader takes that for a session.
 */
function signOutMarkFile(sessionFile: string): string {
    return `${sessionFile}.signed-out`;
}

/** The mark of the last sign-out, or an empty string when there has been none. */
export function readSignOutMark(sessionFile: string): string {
    try {
        return readFileSync(signOutMarkFile(sessionFile), 'utf8').trim();
    } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
            return '';
        }
        throw error;
    }
}

/** What is in the session file, whatever sign-out mark it names. Undefined when that is not a session. */
function readStoredSession(file: string): StoredSession | undefined {
    try {
        const stored = JSON.parse(readFileSync(file, 'utf8')) as Partial<StoredSession>;
        const { signed_out: signedOut, ...session } = stored;
        if (!isTokenSession(session) || (signedOut !== undefined && typeof signedOut !== 'string')) {
            return undefined;
        }
        return stored as StoredSession;
    } catch {
        return undefined;
    }
}

export function readSession(file: string): TokenSession | undefined {
    try {
        const stored = readStoredSession(file);
        // A session that names another mark was left by a sign-in that began before the last sign-out.
        if (!stored || (stored.signed_out ?? '') !== readSignOutMark(file)) {
            return undefined;
        }
        const { signed_out: _signedOut, ...session } = stored;
        return session;
    } catch {
        return undefined;
    }
}

/** `signOutMark` is the mark read when the sign-in began; without it the session is written as of now. */
export function writeSession(file: string, session: TokenSession, signOutMark: string = readSignOutMark(file)): void {
    const stored: StoredSession = signOutMark ? { ...session, signed_out: signOutMark } : session;
    writeBeside(file, JSON.stringify(stored));
}

function writeBeside(file: string, content: string): void {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    // Write beside the target and rename only after success so a failed write cannot truncate what is there.
    const temp = join(dirname(file), `.auth-${process.pid}-${randomUUID()}.tmp`);
    try {
        writeFileSync(temp, content, { encoding: 'utf8', mode: 0o600 });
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

export interface ExpectedIssuer {
    value: string;
    /** Refuse a response that names no issuer at all. */
    required: boolean;
}

export async function createLoginCallbackServer(expectedState: string, expectedIssuer?: ExpectedIssuer): Promise<LoginServer> {
    const pending = createDeferred<string>();
    // A refused sign-in rejects before anyone may be waiting; the caller still sees it from waitForCode().
    void pending.promise.catch(() => undefined);
    let settled = false;
    const server = createServer((request, response) => {
        const url = new URL(request.url || '/', 'http://127.0.0.1');
        if (url.pathname !== '/cb') {
            response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
            response.end('not found');
            return;
        }
        const code = url.searchParams.get('code') || '';
        const state = url.searchParams.get('state') || '';
        const error = url.searchParams.get('error') || '';
        if (!safeEqual(state, expectedState) || (!code && !error)) {
            response.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
            response.end('<p>Login callback was rejected. Return to the CLI and try again.</p>');
            return;
        }
        if (expectedIssuer) {
            // RFC 9207 §2.4: the response, a code or an error, has to come from the service that was asked.
            // The state matched, so this is the answer to this sign-in and nothing later can replace it.
            const issuer = url.searchParams.get('iss');
            if (issuer === null ? expectedIssuer.required : issuer !== expectedIssuer.value) {
                response.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
                response.end('<p>Login callback was rejected. Return to the CLI and try again.</p>');
                if (!settled) {
                    settled = true;
                    pending.reject(new Error(issuer === null
                        ? 'The sign-in response does not name the service that sent it. Run cocos auth again.'
                        : 'The sign-in response came from another service than the one asked. Run cocos auth again.'));
                }
                return;
            }
        }
        if (error) {
            // RFC 6749 §4.1.2.1: the service reports a refused or failed authorization on the same redirect.
            response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            response.end('<p>Sign-in was not completed. Return to the terminal.</p>');
            if (!settled) {
                settled = true;
                pending.reject(new Error(`Sign-in was not completed${describeOAuthError(error)}. Run cocos auth again.`));
            }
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

export interface AuthCodeGrant {
    code: string;
    /** Must be the redirect URI sent in the authorization request. */
    redirectUri: string;
    /** The verifier whose challenge was sent in the authorization request. */
    codeVerifier: string;
}

export async function exchangeAuthCode(
    tokenEndpoint: string,
    grant: AuthCodeGrant,
    fetchImpl: typeof fetch = fetch,
    timeoutMs: number = TOKEN_EXCHANGE_TIMEOUT_MS,
): Promise<TokenSession> {
    // A public client: it identifies itself with client_id and proves the login attempt with the verifier.
    const form = new URLSearchParams({
        grant_type: 'authorization_code',
        code: grant.code,
        redirect_uri: grant.redirectUri,
        client_id: OAUTH_CLIENT_ID,
        code_verifier: grant.codeVerifier,
    });
    return requestToken(tokenEndpoint, {
        method: 'POST',
        redirect: 'error',
        headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            Accept: 'application/json',
        },
        body: form.toString(),
    }, fetchImpl, timeoutMs);
}

export async function startLogin(options: {
    sessionFile: string;
    timeoutMs: number;
    open?: (url: string) => void;
    fetchImpl?: typeof fetch;
    log?: (line: string) => void;
    tokenTimeoutMs?: number;
    metadataTimeoutMs?: number;
}): Promise<void> {
    const log = options.log ?? ((line: string) => console.log(line));
    // A sign-out that completes while this attempt is under way ends it: see signOutMarkFile.
    const signOutMark = readSignOutMark(options.sessionFile);
    // Fail on a bad COCOS_AUTH_URL or COCOS_TOKEN_URL before opening a browser or accepting a callback.
    const endpoints = await resolveEndpoints(process.env, options.fetchImpl, options.metadataTimeoutMs);
    const state = randomBytes(32).toString('base64url');
    // The verifier stays in this process; only its hash goes through the browser.
    const pkce = createPkcePair();
    const callback = await createLoginCallbackServer(
        state,
        endpoints.issuer ? { value: endpoints.issuer, required: endpoints.issuerRequired } : undefined,
    );
    const codePromise = callback.waitForCode();
    void codePromise.catch(() => undefined);
    const authorizeUrl = buildAuthorizeUrl(endpoints.authorizationEndpoint, callback.redirectUri, state, pkce.challenge);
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
                timer = setTimeout(() => reject(new Error('Login timed out. Run cocos auth again.')), options.timeoutMs);
            }),
        ]);
        const tokens = await exchangeAuthCode(
            endpoints.tokenEndpoint,
            { code, redirectUri: callback.redirectUri, codeVerifier: pkce.verifier },
            options.fetchImpl,
            options.tokenTimeoutMs ?? TOKEN_EXCHANGE_TIMEOUT_MS,
        );
        commitSession(options.sessionFile, {
            ...tokens,
            ...(endpoints.revocationEndpoint ? { revocation_endpoint: endpoints.revocationEndpoint } : {}),
        }, signOutMark);
        log('Signed in.');
        log(`Expires: ${new Date(tokens.expire_at).toISOString()}`);
    } finally {
        if (timer) {
            clearTimeout(timer);
        }
        await callback.close();
    }
}

const SIGNED_OUT_MEANWHILE = 'Signed out while this sign-in was in progress. Run cocos auth again.';

/** Saves the session of a sign-in that began under `signOutMark`, unless a sign-out has completed since. */
function commitSession(file: string, session: TokenSession, signOutMark: string): void {
    if (readSignOutMark(file) !== signOutMark) {
        throw new Error(SIGNED_OUT_MEANWHILE);
    }
    writeSession(file, session, signOutMark);
    if (readSignOutMark(file) === signOutMark) {
        return;
    }
    // The sign-out came between the check and the write. Readers already ignore what was written;
    // take it off the disk too, unless the sign-out or a later sign-in has replaced it.
    const stored = readStoredSession(file);
    if (stored && stored.access_token === session.access_token && (stored.signed_out ?? '') === signOutMark) {
        rmSync(file, { force: true });
    }
    throw new Error(SIGNED_OUT_MEANWHILE);
}

/**
 * Signing out removes the session from this machine whatever the service answers. Before that, a session
 * that can be renewed is revoked at the service that issued it (RFC 7009), when that service has said where.
 */
export async function runLogout(
    sessionFile: string,
    log: (line: string) => void = console.log,
    fetchImpl: typeof fetch = fetch,
    timeoutMs: number = REVOCATION_TIMEOUT_MS,
): Promise<void> {
    // The mark first: from here on no sign-in that began earlier can leave a session, also one that is
    // waiting for its token response right now and would write after the session is removed below.
    writeBeside(signOutMarkFile(sessionFile), randomUUID());
    // Whatever is in the file is signed out, also what a sign-in from before an earlier sign-out left there.
    const session = readStoredSession(sessionFile);
    if (session?.refresh_token && session.revocation_endpoint) {
        const revoked = await revokeToken(session.revocation_endpoint, session.refresh_token, fetchImpl, timeoutMs);
        if (!revoked) {
            log('The service did not confirm that the login is revoked. It is removed from this machine.');
        }
    }
    const removed = clearSession(sessionFile);
    log(session || removed ? 'Signed out.' : 'Not signed in.');
}

/** Removes the session file. False when there was none. */
function clearSession(file: string): boolean {
    try {
        unlinkSync(file);
        return true;
    } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
            return false;
        }
        throw error;
    }
}

/** RFC 7009 §2: the service answers 200 for a token it has revoked and for one it does not know. */
export async function revokeToken(
    revocationEndpoint: string,
    refreshToken: string,
    fetchImpl: typeof fetch = fetch,
    timeoutMs: number = REVOCATION_TIMEOUT_MS,
): Promise<boolean> {
    const form = new URLSearchParams({
        token: refreshToken,
        token_type_hint: 'refresh_token',
        client_id: OAUTH_CLIENT_ID,
    });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const response = await fetchImpl(revocationEndpoint, {
            method: 'POST',
            // The token goes to the endpoint recorded at sign-in and nowhere that endpoint points to.
            redirect: 'error',
            headers: {
                'Content-Type': 'application/x-www-form-urlencoded',
                Accept: 'application/json',
            },
            body: form.toString(),
            signal: controller.signal,
        });
        return response.ok && !response.redirected;
    } catch {
        // Not reachable, too slow, or a redirect. Nothing the service or the network says is printed.
        return false;
    } finally {
        clearTimeout(timer);
    }
}

async function requestToken(
    tokenEndpoint: string,
    init: RequestInit,
    fetchImpl: typeof fetch,
    timeoutMs: number = TOKEN_EXCHANGE_TIMEOUT_MS,
): Promise<TokenSession> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response: Response;
    try {
        try {
            response = await fetchImpl(tokenEndpoint, {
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
            // RFC 6749 §5.2: a refused request is a JSON body with an `error` code. Only that code is printed.
            let refused: TokenBody = {};
            try {
                refused = await readTokenBody(response);
            } catch (error) {
                if (controller.signal.aborted || isAbortError(error)) {
                    throw new Error('Token request timed out.');
                }
            }
            throw new Error(`Token request failed${describeOAuthError(refused.error) || `: HTTP ${response.status}`}.`);
        }
        let body: TokenBody;
        try {
            body = await readTokenBody(response);
        } catch (error) {
            if (controller.signal.aborted || isAbortError(error)) {
                throw new Error('Token request timed out.');
            }
            throw error;
        }
        // RFC 6749 §5.1: the fields sit at the top level of the JSON object.
        const accessToken = body.access_token;
        const refreshToken = body.refresh_token;
        const expiresIn = body.expires_in;
        const bearer = typeof body.token_type === 'string' && body.token_type.toLowerCase() === 'bearer';
        if (typeof accessToken !== 'string' || !accessToken || !bearer || !Number.isSafeInteger(expiresIn)
            || (refreshToken !== undefined && (typeof refreshToken !== 'string' || !refreshToken))) {
            throw new Error('Token response is incomplete.');
        }
        if ((expiresIn as number) <= 0) {
            throw new Error('Token response has already expired.');
        }
        const expireAt = Date.now() + (expiresIn as number) * 1000;
        if (!isValidExpireAt(expireAt)) {
            throw new Error('Token response is incomplete.');
        }
        return {
            access_token: accessToken,
            ...(refreshToken ? { refresh_token: refreshToken } : {}),
            expire_at: expireAt,
        };
    } finally {
        clearTimeout(timer);
    }
}

type TokenBody = Record<string, unknown>;

async function readTokenBody(response: Response): Promise<TokenBody> {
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
    let parsed: unknown;
    try {
        parsed = JSON.parse(text);
    } catch {
        throw new Error('Token response is not valid JSON.');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('Token response is not valid JSON.');
    }
    return parsed as TokenBody;
}

/**
 * The error codes of the authorization response (RFC 6749 §4.1.2.1) and of the token response (§5.2).
 * Only these are printed, from this list. Anything else the service or a redirect sends is text this
 * program does not know, which may carry credentials whatever its shape, and gets the generic message.
 */
const OAUTH_ERROR_CODES: ReadonlySet<string> = new Set([
    'access_denied',
    'invalid_client',
    'invalid_grant',
    'invalid_request',
    'invalid_scope',
    'server_error',
    'temporarily_unavailable',
    'unauthorized_client',
    'unsupported_grant_type',
    'unsupported_response_type',
]);

function describeOAuthError(value: unknown): string {
    return typeof value === 'string' && OAUTH_ERROR_CODES.has(value) ? ` (${value})` : '';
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
        && (value.refresh_token === undefined || (typeof value.refresh_token === 'string' && value.refresh_token.length > 0))
        // The refresh token is sent there on sign-out, so the file may not name an address sign-in would refuse.
        && (value.revocation_endpoint === undefined || (typeof value.revocation_endpoint === 'string' && isServiceUrl(value.revocation_endpoint)))
        && isValidExpireAt(value.expire_at);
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
