import { createHash } from 'crypto';
import { join } from 'path';
import { defaultSessionFile, readSession, resolveClientId, sessionClientId } from '../../auth/oauth';

/**
 * Platform packages released with a server-managed key.
 *
 * Such a package carries its builder configuration and hooks encrypted, and no key. Its package.json names the
 * key in `cocosPlatformKey`, and its `loader/loader.cjs` fetches that key with the access token of the sign-in:
 * `await loader.initialize({ accessToken, environment })` before the configuration or the hooks are loaded.
 * The request and the key stay inside the loader's native code; this program hands over the token and never
 * sees the key.
 *
 * Fetching the key is the authorization of the build: without a sign-in the service accepts for this package,
 * the platform does not load, and what is built for it fails with one of the errors below. Nothing here signs
 * in on its own. The caller, a person or an agent, reads the error and decides.
 */
export interface PlatformKeyIdentity {
    releaseId: string;
    channelCode: string;
    platformCode: string;
    environment: string;
}

export type PlatformKeyFailure =
    /** No stored sign-in, or one made as another client than COCOS_OAUTH_CLIENT_ID names now. */
    | 'sign-in-required'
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
    /** Which sign-in the key was fetched with. Not the token. */
    signIn: string;
}

/** Packages whose key is in the loader's memory, by package directory. */
const open = new Map<string, OpenPackage>();
/** One request per package at a time: the loader drops the key it holds when another initialization starts. */
const pending = new Map<string, Promise<void>>();

/** Whether the configuration and hooks of this package can be loaded now. */
export function isPlatformKeyOpen(root: string): boolean {
    return open.has(root);
}

/**
 * Makes the package loadable: fetches its key with the stored sign-in.
 * Does nothing when the key is already held and the sign-in is still the one it was fetched with. After another
 * sign-in it asks again, as the loader requires, and after the sign-in is gone it drops the key.
 */
export async function openPlatformKey(root: string, platform: string, identity: PlatformKeyIdentity, options: PlatformKeyOptions = {}): Promise<void> {
    // Wait for a request already on its way, then look again: it may have been made with another sign-in.
    for (let running = pending.get(root); running; running = pending.get(root)) {
        await running.catch(() => undefined);
    }
    const request = openNow(root, platform, identity, options).finally(() => pending.delete(root));
    pending.set(root, request);
    return request;
}

async function openNow(root: string, platform: string, identity: PlatformKeyIdentity, options: PlatformKeyOptions): Promise<void> {
    const env = options.env ?? process.env;
    const held = open.get(root);
    const drop = () => {
        open.delete(root);
        try {
            held?.loader.close();
        } catch {
            // The key is forgotten here either way.
        }
    };

    const clientId = resolveClientId(env);
    const session = readSession(options.sessionFile ?? defaultSessionFile());
    if (!session || sessionClientId(session) !== clientId) {
        drop();
        throw new PlatformKeyError(platform, 'sign-in-required', session
            ? `Building ${platform} needs a sign-in as client ${clientId}; the stored one was made as ${sessionClientId(session)}. Run cocos auth, then build again.`
            : `Building ${platform} needs a sign-in. Run cocos auth, then build again.`);
    }
    const signIn = createHash('sha256').update(clientId).update('\n').update(session.access_token).digest('hex');
    if (held?.signIn === signIn) {
        return;
    }

    let loader = held?.loader;
    try {
        loader ??= loadPlatformLoader(root, options.load);
        // The loader drops the key it holds before it asks, also when the request then fails.
        open.delete(root);
        await loader.initialize({ accessToken: session.access_token, environment: identity.environment });
    } catch (error) {
        throw describeFailure(platform, identity, clientId, error, session.access_token);
    }
    open.set(root, { loader, signIn });
}

function loadPlatformLoader(root: string, load: (file: string) => unknown = require): PlatformLoader {
    const loader = load(join(root, 'loader', 'loader.cjs')) as Partial<PlatformLoader> | undefined;
    if (typeof loader?.initialize !== 'function' || typeof loader.close !== 'function') {
        throw new Error('its loader does not fetch a key');
    }
    return loader as PlatformLoader;
}

function describeFailure(platform: string, identity: PlatformKeyIdentity, clientId: string, error: unknown, token: string): PlatformKeyError {
    // Nothing the loader says should carry the token, and nothing printed here will.
    const text = (error instanceof Error ? error.message : String(error)).split(token).join('[token]');
    const status = Number(/\(HTTP (\d{3})\)/.exec(text)?.[1]);
    const key = `release ${identity.releaseId}, ${identity.environment}`;
    if (status === 401) {
        return new PlatformKeyError(platform, 'sign-in-rejected',
            `The sign-in is not accepted for building ${platform} (HTTP 401): it has expired, or it was not made at the ${identity.environment} service this package belongs to. Run cocos auth, then build again.`);
    }
    if (status === 403) {
        return new PlatformKeyError(platform, 'not-allowed',
            `Building ${platform} is not allowed for this sign-in (HTTP 403): its key is disabled for the partner of client ${clientId}, or the sign-in names no partner.`);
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
            `The key service's answer is not for this package of ${platform} (${key}, partner ${identity.channelCode}). The sign-in of client ${clientId} may belong to another partner.`);
    }
    if (/Key request failed/.test(text)) {
        return new PlatformKeyError(platform, 'unavailable', `Could not reach the key service for ${platform}. Check the network, then build again.`);
    }
    return new PlatformKeyError(platform, 'unsupported', `The package of platform ${platform} cannot be loaded: ${text}`);
}

/** Drops every key this process holds. */
export function closePlatformKeys(): void {
    for (const [root, { loader }] of open) {
        open.delete(root);
        try {
            loader.close();
        } catch {
            // Keep closing the others.
        }
    }
}
