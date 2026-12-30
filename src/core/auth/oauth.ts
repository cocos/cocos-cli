import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'crypto';
import { spawn, type ChildProcess, type SpawnOptions } from 'child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'fs';
import { createServer, type Server } from 'http';
import { homedir } from 'os';
import { dirname, join } from 'path';
import { discoverMetadata, METADATA_TIMEOUT_MS } from './metadata';
import { readConfiguredUrl, readServiceUrl, trimSlash } from './service-url';

type SpawnFn = (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess;

/**
 * Sign-in is the OAuth 2.0 authorization code grant for a public native client:
 * a loopback redirect (RFC 8252 §7.3) and S256 PKCE (RFC 7636) on every attempt.
 *
 * Run against the authorization service's test deployment on 2026-12-17, with COCOS_AUTH_URL and
 * COCOS_TOKEN_URL naming it: a sign-in with the registered client id below, and the service's refusal of
 * an authorization request without a challenge and of a token request whose verifier is missing or wrong.
 *
 * The SUD login page is https://auth.sud.tech, or the same host with an environment label in front.
 * The browser opens its OAuth page, /oauth/authorize, which signs the user in when needed and keeps the request.
 * /api/open/oauth2/authorize is the interface behind that page, not a page: without a session it redirects to
 * the login page of another product, which asks for a `channel` and reports a missing URL parameter.
 * A labelled login host exchanges the token on the matching CLI host. COCOS_AUTH_URL may name the
 * login page, its /oauth prefix or the interface prefix. COCOS_TOKEN_URL overrides the token host.
 *
 * A SUD login host always opens its OAuth page, whatever its metadata (RFC 8414) advertises. The token
 * endpoint is COCOS_TOKEN_URL when set, then the published one, then the one derived from the login host.
 * Metadata also names the issuer the callback is checked against (RFC 9207).
 */
export const OAUTH_CLIENT_ID = 'cocos-cli';

/**
 * The client this program runs as. COCOS_OAUTH_CLIENT_ID names another registered client, which is how a
 * partner's platform runs this program under its own identity; without it the client is the one above.
 *
 * Only the client above signs in here (startLogin). Another client takes the token its platform provides
 * (build-token.ts), so a sign-in made as that client would be read by nothing, and it would replace the one
 * stored for the client above.
 */
export function resolveClientId(env: NodeJS.ProcessEnv = process.env): string {
    const value = env.COCOS_OAUTH_CLIENT_ID?.trim();
    if (!value) {
        return OAUTH_CLIENT_ID;
    }
    // RFC 6749 appendix A.1: visible ASCII. It goes into a URL and a form body, never into a shell.
    if (!/^[\x21-\x7e]+$/.test(value)) {
        throw new Error('COCOS_OAUTH_CLIENT_ID is not a valid client id.');
    }
    return value;
}

/** Where the endpoints are when the service publishes no metadata. */
export const OAUTH_PATHS = {
    authorize: '/authorize',
    token: '/token',
};

/** Separate from the browser-callback timeout: covers the token HTTP round-trip and body read. */
export const TOKEN_EXCHANGE_TIMEOUT_MS = 30_000;

export const OAUTH_ENDPOINTS = {
    auth: 'https://auth.sud.tech',
};

/** The page the browser opens sits under this prefix of the login-page host. */
const SUD_OAUTH_PAGE_PREFIX = '/oauth';

/** The OAuth interfaces, the token endpoint among them, sit under this prefix. Never opened in a browser. */
const SUD_OAUTH_API_PREFIX = '/api/open/oauth2';

/** Production login host. A labelled deployment puts its environment name in front of this host. */
const SUD_LOGIN_HOST = 'auth.sud.tech';

/** CLI token host suffix for a labelled login deployment. */
const SUD_CLI_HOST_SUFFIX = 'openpaas-cli.s00.tech';

/**
 * The environment label of a SUD login host, or undefined when the host is not one.
 * The empty string is the production login host.
 */
function sudLoginLabel(hostname: string): string | undefined {
    if (hostname === SUD_LOGIN_HOST) {
        return '';
    }
    const suffix = `-${SUD_LOGIN_HOST}`;
    if (!hostname.endsWith(suffix)) {
        return undefined;
    }
    const label = hostname.slice(0, -suffix.length);
    return /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(label) ? label : undefined;
}

/**
 * The OAuth bases of a SUD login-page address, or of that address already written with one of the OAuth prefixes.
 * Any other path is left as the caller wrote it.
 */
export function sudOauthBases(issuer: string): { authorizationBase: string; tokenBase: string } | undefined {
    let url: URL;
    try {
        url = new URL(trimSlash(issuer));
    } catch {
        return undefined;
    }
    if (url.protocol !== 'https:' || url.port || url.username || url.password) {
        return undefined;
    }
    const label = sudLoginLabel(url.hostname);
    if (label === undefined) {
        return undefined;
    }
    const path = trimSlash(url.pathname);
    if (path && path !== SUD_OAUTH_PAGE_PREFIX && path !== SUD_OAUTH_API_PREFIX) {
        return undefined;
    }
    return {
        authorizationBase: `${url.origin}${SUD_OAUTH_PAGE_PREFIX}`,
        tokenBase: label
            ? `https://${label}-${SUD_CLI_HOST_SUFFIX}${SUD_OAUTH_API_PREFIX}`
            : `${url.origin}${SUD_OAUTH_API_PREFIX}`,
    };
}

/**
 * The issuer of a SUD login deployment is the login-page origin.
 * `/oauth` and `/api/open/oauth2` are only where the endpoints sit, so every documented spelling names the same issuer.
 * Any other address stays the issuer as configured.
 */
export function sudDeploymentIssuer(configured: string): string {
    if (!sudOauthBases(configured)) {
        return configured;
    }
    return new URL(trimSlash(configured)).origin;
}

/**
 * The issuer identifier of the service: the authorization address as it is configured. What the service
 * says about who it is, in its metadata (RFC 8414 §3.3) and on the callback (RFC 9207 §2.4), is compared
 * with this string as written.
 */
export function resolveIssuer(env: NodeJS.ProcessEnv = process.env): string {
    return readConfiguredUrl(env.COCOS_AUTH_URL, OAUTH_ENDPOINTS.auth, 'COCOS_AUTH_URL');
}

/** The address the configured paths sit under: the issuer without the slash it may end in. */
export function resolveAuthUrl(env: NodeJS.ProcessEnv = process.env): string {
    return trimSlash(resolveIssuer(env));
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
    /** The callback has to come from this issuer: a response that names another one is refused. */
    issuer: string;
    /** The service's metadata says every authorization response names its issuer, so one that does not is refused. */
    issuerRequired: boolean;
}

/**
 * The endpoints of the service the environment names.
 *
 * Authorization, highest first: the OAuth page of a SUD login host, the metadata, the generic `/authorize`.
 * Token, highest first: COCOS_TOKEN_URL, the metadata, the host derived from a SUD login host, the generic `/token`.
 *
 * The derived token host is a guess from the login host's name, so what the service publishes wins over it.
 * When there is metadata, its issuer is the one the callback is checked against.
 */
export async function resolveEndpoints(
    env: NodeJS.ProcessEnv = process.env,
    fetchImpl: typeof fetch = fetch,
    timeoutMs: number = METADATA_TIMEOUT_MS,
): Promise<AuthEndpoints> {
    // Both addresses are checked before anything is asked of the network.
    const configured = resolveIssuer(env);
    const issuer = sudDeploymentIssuer(configured);
    const tokenBase = resolveTokenUrl(env);
    const configuredTokenEndpoint = `${tokenBase}${OAUTH_PATHS.token}`;
    const metadata = await discoverMetadata(issuer, fetchImpl, timeoutMs);
    const sud = sudOauthBases(configured);
    // A configured SUD login host already names the browser page. Metadata must not send the
    // browser to the interface behind that page.
    const authorizationEndpoint = sud
        ? `${sud.authorizationBase}${OAUTH_PATHS.authorize}`
        : (metadata?.authorizationEndpoint ?? `${trimSlash(issuer)}${OAUTH_PATHS.authorize}`);
    let tokenEndpoint = configuredTokenEndpoint;
    if (!env.COCOS_TOKEN_URL?.trim()) {
        if (metadata) {
            tokenEndpoint = metadata.tokenEndpoint;
        } else if (sud) {
            tokenEndpoint = `${sud.tokenBase}${OAUTH_PATHS.token}`;
        }
    }
    if (!metadata) {
        // No metadata, or none that could be read this time. The service is still the one configured,
        // so a callback that names another issuer is refused; one that names none is how such a service answers.
        return { authorizationEndpoint, tokenEndpoint, issuer, issuerRequired: false };
    }
    return {
        authorizationEndpoint,
        tokenEndpoint,
        issuer: metadata.issuer,
        issuerRequired: metadata.issOnAuthorizationResponse,
    };
}

export interface TokenSession {
    access_token: string;
    /** Present when the authorization service grants this client refresh. */
    refresh_token?: string;
    /** Unix milliseconds, computed from the token response's `expires_in` when it arrives. */
    expire_at: number;
    /** The client the sign-in was made as: OAUTH_CLIENT_ID, which a session written before this was recorded does not name. */
    client_id?: string;
}

/** The client a stored session belongs to. */
export function sessionClientId(session: TokenSession): string {
    return session.client_id ?? OAUTH_CLIENT_ID;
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

export function buildAuthorizeUrl(
    authorizationEndpoint: string, redirectUri: string, state: string, challenge: string, clientId: string = OAUTH_CLIENT_ID,
): string {
    const url = new URL(authorizationEndpoint);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('client_id', clientId);
    url.searchParams.set('redirect_uri', redirectUri);
    url.searchParams.set('state', state);
    url.searchParams.set('code_challenge', challenge);
    url.searchParams.set('code_challenge_method', 'S256');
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

/** The parameters of an authorization response that sign-in reads (RFC 6749 §4.1.2, RFC 9207 §2). */
const RESPONSE_PARAMETERS = ['state', 'code', 'error', 'iss'];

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
        // The state matched, so this is the answer to this sign-in and nothing later can replace it.
        // A refusal below ends the sign-in before any code is exchanged.
        const refuse = (message: string) => {
            response.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
            response.end('<p>Login callback was rejected. Return to the CLI and try again.</p>');
            if (!settled) {
                settled = true;
                pending.reject(new Error(`${message} Run cocos auth again.`));
            }
        };
        // RFC 6749 §3.1: a parameter may not appear more than once. Reading the first of two values
        // would let a response through that also says something else.
        if (RESPONSE_PARAMETERS.some((name) => url.searchParams.getAll(name).length > 1)) {
            refuse('The sign-in response repeats a parameter.');
            return;
        }
        if (expectedIssuer) {
            // RFC 9207 §2.4: the response, a code or an error, has to come from the service that was asked.
            const issuer = url.searchParams.get('iss');
            if (issuer === null ? expectedIssuer.required : issuer !== expectedIssuer.value) {
                refuse(issuer === null
                    ? 'The sign-in response does not name the service that sent it.'
                    : 'The sign-in response came from another service than the one asked.');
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
    /** Must be the client of the authorization request. Without it: OAUTH_CLIENT_ID. */
    clientId?: string;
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
        client_id: grant.clientId ?? OAUTH_CLIENT_ID,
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
    // Fail on a bad COCOS_AUTH_URL, COCOS_TOKEN_URL or COCOS_OAUTH_CLIENT_ID before opening a browser or accepting a callback.
    const clientId = resolveClientId();
    if (clientId !== OAUTH_CLIENT_ID) {
        throw new Error(`cocos auth signs in as the client ${OAUTH_CLIENT_ID}, and COCOS_OAUTH_CLIENT_ID names ${clientId}. Another client does not sign in here: its platform provides the access token of its builds. Nothing was signed in, and the stored sign-in is unchanged. Unset COCOS_OAUTH_CLIENT_ID to sign in as ${OAUTH_CLIENT_ID}.`);
    }
    const endpoints = await resolveEndpoints(process.env, options.fetchImpl, options.metadataTimeoutMs);
    const state = randomBytes(32).toString('base64url');
    // The verifier stays in this process; only its hash goes through the browser.
    const pkce = createPkcePair();
    const callback = await createLoginCallbackServer(state, { value: endpoints.issuer, required: endpoints.issuerRequired });
    const codePromise = callback.waitForCode();
    void codePromise.catch(() => undefined);
    const authorizeUrl = buildAuthorizeUrl(endpoints.authorizationEndpoint, callback.redirectUri, state, pkce.challenge, clientId);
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
            { code, redirectUri: callback.redirectUri, codeVerifier: pkce.verifier, clientId },
            options.fetchImpl,
            options.tokenTimeoutMs ?? TOKEN_EXCHANGE_TIMEOUT_MS,
        );
        // The session names its client, always the one of this program: a token of one client is not a sign-in for another.
        writeSession(options.sessionFile, { ...tokens, client_id: clientId });
        log('Signed in.');
        log(`Expires: ${new Date(tokens.expire_at).toISOString()}`);
    } finally {
        if (timer) {
            clearTimeout(timer);
        }
        await callback.close();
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
        && (value.client_id === undefined || (typeof value.client_id === 'string' && value.client_id.length > 0))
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
