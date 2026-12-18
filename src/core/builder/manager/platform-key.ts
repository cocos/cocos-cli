import { createHash } from 'crypto';
import { join } from 'path';
import { ACCESS_TOKEN_ENV, describeMissingBuildToken, resolveBuildToken, type BuildToken } from '../../auth/build-token';
import { isPlatformAccessTokenGiven } from './platform-token';

/**
 * Platform packages released with a server-managed key.
 *
 * Such a package carries its builder configuration and hooks encrypted, and no key. Its package.json names the
 * key in `cocosPlatformKey`, and its `loader/loader.cjs` fetches that key with the access token of the build:
 * `await loader.initialize({ accessToken, environment })` before the configuration or the hooks are loaded.
 * The request and the key stay inside the loader's native code; this program hands over the token and never
 * sees the key.
 *
 * The token is the one build-token.ts describes: the sign-in stored on this machine for the client cocos-cli,
 * OPENPAAS_ACCESS_TOKEN for any other client.
 *
 * Fetching the key is the authorization of the build: without a token the service accepts for this package,
 * the platform does not load, and what is built for it fails with one of the errors below. Every build asks
 * again, and a key the service no longer releases ends with the tasks that were running with it. Nothing here
 * signs in on its own. The caller, a person or an agent, reads the error and decides.
 */
export interface PlatformKeyIdentity {
    releaseId: string;
    channelCode: string;
    platformCode: string;
    environment: string;
}

export type PlatformKeyFailure =
    /** The client is cocos-cli and there is no stored sign-in to ask with: none, an expired one, or one made as another client. */
    | 'sign-in-required'
    /** The client is another one, and its platform did not provide the token in OPENPAAS_ACCESS_TOKEN. */
    | 'token-required'
    /** The service did not accept the token (HTTP 401): expired, revoked or not its own. */
    | 'sign-in-rejected'
    /** The key is disabled for this partner, or the token names no partner (HTTP 403). */
    | 'not-allowed'
    /** No key is registered for this release, partner and platform (HTTP 404). */
    | 'not-registered'
    /** No answer, an answer that is not for this package, or a service error. */
    | 'unavailable'
    /** The package cannot be loaded on this machine or by this program. */
    | 'unsupported';

export class PlatformKeyError extends Error {
    readonly code = 'ERR_COCOS_PLATFORM_KEY';
    constructor(readonly platform: string, readonly failure: PlatformKeyFailure, message: string) {
        super(message);
        this.name = 'PlatformKeyError';
    }
}

/** What `loader/loader.cjs` of a protected package exports, beside being the function that loads a module. */
interface PlatformLoader {
    initialize(options: { accessToken: string; environment: string }): Promise<void>;
    close(): void;
}

export interface PlatformKeyOptions {
    env?: NodeJS.ProcessEnv;
    sessionFile?: string;
    /** Loads `loader/loader.cjs` of a package. */
    load?: (file: string) => unknown;
}

const IDENTITY_FIELDS = ['releaseId', 'channelCode', 'platformCode', 'environment'] as const;

/**
 * The key a package.json names, or undefined for a package that needs none.
 * A `cocosPlatformKey` that is not four non-empty strings is a broken package, not an unprotected one.
 */
export function readPlatformKeyIdentity(manifest: { cocosPlatformKey?: unknown }, platform: string): PlatformKeyIdentity | undefined {
    const value = manifest.cocosPlatformKey;
    if (value === undefined) {
        return undefined;
    }
    const record = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
    if (!IDENTITY_FIELDS.every((field) => typeof record[field] === 'string' && record[field])) {
        throw new PlatformKeyError(platform, 'unsupported', `The package of platform ${platform} names its key incompletely (cocosPlatformKey in its package.json).`);
    }
    return Object.fromEntries(IDENTITY_FIELDS.map((field) => [field, record[field]])) as unknown as PlatformKeyIdentity;
}

interface OpenPackage {
    loader: PlatformLoader;
    /** Which token the key was fetched with: a digest, not the token. */
    signIn: string;
}

/** Packages whose key is in the loader's memory, by package directory. */
const open = new Map<string, OpenPackage>();
/** One request per package at a time: the loader drops the key it holds when another initialization starts. */
const pending = new Map<string, { signIn: string; request: Promise<void> }>();
/** How many tasks are running with the key of a package. */
const running = new Map<string, number>();
/** Why the service last refused the key of a package, until it releases it again. */
const refused = new Map<string, PlatformKeyError>();

/** Whether the configuration and hooks of this package can be loaded now. */
export function isPlatformKeyOpen(root: string): boolean {
    return open.has(root);
}

/**
 * Authorizes one use of the package, and makes it loadable: asks the service for its key with the token of the
 * build. Every use asks, also when the key is already held: what the service decides for a token can change,
 * and a key fetched once must not authorize every later build of a long-running program.
 *
 * Two cases do not ask. Requests made at the same time with the same token share one request and its answer.
 * And while a task runs with the key (usePlatformKey), a use with the same token belongs to what that task was
 * authorized for, and asking would take the key from under it: the loader drops the key it holds before it asks.
 *
 * Without a token it refuses, and leaves a key that is held to the tasks that are running with it.
 */
export async function openPlatformKey(root: string, platform: string, identity: PlatformKeyIdentity, options: PlatformKeyOptions = {}): Promise<void> {
    const env = options.env ?? process.env;
    for (;;) {
        const token = resolveBuildToken({ env, sessionFile: options.sessionFile });
        if (token.accessToken === undefined) {
            // A token given in the variable is not what the client cocos-cli builds with. Say so to the one who set it.
            const ignored = token.source === 'sign-in' && isPlatformAccessTokenGiven(env)
                ? ` ${ACCESS_TOKEN_ENV} is set, and is read only for another client than ${token.clientId} (COCOS_OAUTH_CLIENT_ID).` : '';
            throw new PlatformKeyError(platform, token.source === 'environment' ? 'token-required' : 'sign-in-required',
                describeMissingBuildToken(token, `Building ${platform}`) + ignored);
        }
        const signIn = createHash('sha256').update(token.clientId).update('\n').update(token.accessToken).digest('hex');
        const asking = pending.get(root);
        if (asking) {
            if (asking.signIn === signIn) {
                return asking.request;
            }
            // Made with another token. Wait for it, then look again.
            await asking.request.catch(() => undefined);
            continue;
        }
        if (open.get(root)?.signIn === signIn && running.get(root)) {
            return;
        }
        const request = fetchPlatformKey(root, platform, identity, token, signIn, options.load).finally(() => pending.delete(root));
        pending.set(root, { signIn, request });
        return request;
    }
}

async function fetchPlatformKey(root: string, platform: string, identity: PlatformKeyIdentity, token: BuildToken, signIn: string, load?: (file: string) => unknown): Promise<void> {
    let loader = open.get(root)?.loader;
    try {
        loader ??= loadPlatformLoader(root, load);
        // The loader drops the key it holds before it asks, also when the request then fails.
        open.delete(root);
        await loader.initialize({ accessToken: token.accessToken, environment: identity.environment });
    } catch (error) {
        const failure = describeFailure(platform, identity, token, error);
        refused.set(root, failure);
        throw failure;
    }
    refused.delete(root);
    open.set(root, { loader, signIn });
}

/**
 * Called where a task starts to run with the package, after the use that authorized it (openPlatformKey).
 * Returns what to call when the task has ended, however it ended. Until then the key stays with the task.
 *
 * Throws when the key is no longer held: between the authorization of this task and its start, the service
 * refused the key to another use, and what it refused then it refuses to this task too.
 */
export async function usePlatformKey(root: string, platform: string): Promise<() => void> {
    for (let asking = pending.get(root); asking; asking = pending.get(root)) {
        await asking.request.catch(() => undefined);
    }
    if (!open.has(root)) {
        throw refused.get(root) ?? new PlatformKeyError(platform, 'unavailable', `The key of ${platform} is not held any more. Build again.`);
    }
    running.set(root, (running.get(root) ?? 0) + 1);
    let ended = false;
    return () => {
        if (!ended) {
            ended = true;
            running.set(root, running.get(root)! - 1);
        }
    };
}

function loadPlatformLoader(root: string, load: (file: string) => unknown = require): PlatformLoader {
    const loader = load(join(root, 'loader', 'loader.cjs')) as Partial<PlatformLoader> | undefined;
    if (typeof loader?.initialize !== 'function' || typeof loader.close !== 'function') {
        throw new Error('its loader does not fetch a key');
    }
    return loader as PlatformLoader;
}

function describeFailure(platform: string, identity: PlatformKeyIdentity, token: BuildToken, error: unknown): PlatformKeyError {
    const { clientId } = token;
    const fromPlatform = token.source === 'environment';
    // What was refused, and what the one who reads this can do about it.
    const held = fromPlatform ? `access token in ${ACCESS_TOKEN_ENV}` : 'sign-in';
    const renew = fromPlatform ? `Provide a current one in ${ACCESS_TOKEN_ENV}, then build again.` : 'Run cocos auth, then build again.';
    // Nothing the loader says should carry the token, and nothing printed here will.
    const text = (error instanceof Error ? error.message : String(error)).split(token.accessToken).join('[token]');
    const status = Number(/\(HTTP (\d{3})\)/.exec(text)?.[1]);
    const key = `release ${identity.releaseId}, ${identity.environment}`;
    if (status === 401) {
        return new PlatformKeyError(platform, 'sign-in-rejected',
            `The ${held} is not accepted for building ${platform} (HTTP 401): it has expired, or it does not come from the ${identity.environment} service this package belongs to. ${renew}`);
    }
    if (status === 403) {
        return new PlatformKeyError(platform, 'not-allowed',
            `Building ${platform} is not allowed for this ${held} (HTTP 403): its key is disabled for the partner of client ${clientId}, or the token names no partner.`);
    }
    if (status === 404) {
        return new PlatformKeyError(platform, 'not-registered',
            `No key is registered for ${platform} (${key}) under the partner of client ${clientId} (HTTP 404). This package was released for partner ${identity.channelCode}.`);
    }
    if (status) {
        return new PlatformKeyError(platform, 'unavailable', `The key service did not release the key of ${platform} (HTTP ${status}). Try again later.`);
    }
    if (/Invalid key service response/.test(text)) {
        return new PlatformKeyError(platform, 'unavailable',
            `The key service's answer is not for this package of ${platform} (${key}, partner ${identity.channelCode}). The ${held} of client ${clientId} may belong to another partner.`);
    }
    if (/Key request failed/.test(text)) {
        return new PlatformKeyError(platform, 'unavailable', `Could not reach the key service for ${platform}. Check the network, then build again.`);
    }
    return new PlatformKeyError(platform, 'unsupported', `The package of platform ${platform} cannot be loaded: ${text}`);
}

/** Drops every key this process holds. */
export function closePlatformKeys(): void {
    running.clear();
    refused.clear();
    for (const [root, { loader }] of open) {
        open.delete(root);
        try {
            loader.close();
        } catch {
            // Keep closing the others.
        }
    }
}
