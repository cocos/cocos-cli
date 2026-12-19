import { AsyncLocalStorage } from 'async_hooks';
import { join } from 'path';
import { ACCESS_TOKEN_ENV, buildTokenDigest, describeMissingBuildToken, resolveBuildToken, type BuildToken } from '../../auth/build-token';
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
 *
 * A package holds one key at a time: its loader drops the key it holds when it asks again. So one task runs
 * with a package at a time, together with what it starts itself (child platforms, later stages). Each task runs
 * with an authorization of its own, made with the token it then works with; a task that starts while another
 * one runs waits for it to end, and asks then.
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
    /** Which token the key was fetched with: a digest, not the token (buildTokenDigest). */
    signIn: string;
    /** A task has started to run with this authorization. The next task asks for one of its own. */
    taken: boolean;
}

/** Packages whose key is in the loader's memory, by package directory. */
const open = new Map<string, OpenPackage>();
/** One request per package at a time: the loader drops the key it holds when another initialization starts. */
const pending = new Map<string, { signIn: string; request: Promise<void> }>();
/** How many tasks are running with the key of a package: one task, and the tasks it started itself. */
const running = new Map<string, number>();
/** Who waits for the tasks that run with a package to end. */
const waiting = new Map<string, Array<() => void>>();
/** The task that is running with a package, named by a value only it and what it starts know. */
const holder = new Map<string, symbol>();
/** The packages the task that is running here holds, each with the name it holds it under. Everything the task starts is inside. */
const holding = new AsyncLocalStorage<ReadonlyMap<string, symbol>>();

/** What a task holds while it runs with a package (usePlatformKey). */
export interface PlatformKeyHold {
    /** The authorization the task runs with: the digest of its token (buildTokenDigest). */
    signIn: string;
    /** Runs the task. What it starts for this package inside belongs to its authorization, and does not ask again. */
    run<T>(task: () => Promise<T>): Promise<T>;
    /** Called when the task has ended, however it ended. */
    release(): void;
}

/** Whether the configuration and hooks of this package can be loaded now. */
export function isPlatformKeyOpen(root: string): boolean {
    return open.has(root);
}

/**
 * Authorizes one use of the package, and makes it loadable: asks the service for its key with the token of the
 * build. Every use asks, also when the key is already held: what the service decides for a token can change,
 * and a key fetched once must not authorize every later build of a long-running program.
 *
 * Three cases do not ask. Requests made at the same time with the same token share one request and its answer.
 * A use made by the task that runs with the key, or by what it started, belongs to the authorization of that
 * task, whatever the token is by now. And a use from elsewhere with the token of the running task is answered
 * by the key that task holds: asking would take the key from under it. Such a use reads the platform; a task
 * that then starts to run asks for itself (usePlatformKey).
 *
 * A use from elsewhere with another token waits until the running task has ended, and asks then.
 *
 * Without a token it refuses, and leaves a key that is held to the task that is running with it.
 */
export async function openPlatformKey(root: string, platform: string, identity: PlatformKeyIdentity, options: PlatformKeyOptions = {}): Promise<void> {
    if (isHeldHere(root)) {
        return;
    }
    for (let told = false; ;) {
        const { token, signIn } = readToken(platform, options);
        const asking = pending.get(root);
        if (asking) {
            if (asking.signIn === signIn) {
                return asking.request;
            }
            // Made with another token. Wait for it, then look again.
            await asking.request.catch(() => undefined);
            continue;
        }
        if (running.get(root)) {
            if (open.get(root)?.signIn === signIn) {
                return;
            }
            told = tellWaiting(platform, told);
            await ended(root);
            continue;
        }
        return ask(root, platform, identity, token, signIn, options.load);
    }
}

/**
 * Called where a task starts to run with the package. Returns what the task holds until it has ended.
 *
 * The task runs with an authorization of its own, made with the token it has now: the one it was created with
 * (openPlatformKey) when no task has run with it since and the token is the same, otherwise one it asks for
 * here. While another task runs with the package it waits: the key that task holds must stay with it, and the
 * service is asked for this task when that one has ended.
 *
 * A task started by the task that runs with the key shares its authorization.
 *
 * Throws what the service answered when it refuses the key to this task.
 */
export async function usePlatformKey(root: string, platform: string, identity: PlatformKeyIdentity, options: PlatformKeyOptions = {}): Promise<PlatformKeyHold> {
    if (isHeldHere(root)) {
        return hold(root, open.get(root)!.signIn, holder.get(root)!);
    }
    for (let told = false; ;) {
        const { token, signIn } = readToken(platform, options);
        const asking = pending.get(root);
        if (asking) {
            await asking.request.catch(() => undefined);
            continue;
        }
        if (running.get(root)) {
            told = tellWaiting(platform, told);
            await ended(root);
            continue;
        }
        const held = open.get(root);
        if (held && held.signIn === signIn && !held.taken) {
            held.taken = true;
            return hold(root, signIn, Symbol(platform));
        }
        await ask(root, platform, identity, token, signIn, options.load);
    }
}

/** Whether this is running inside the task that holds the key of the package. */
function isHeldHere(root: string): boolean {
    const name = holding.getStore()?.get(root);
    return name !== undefined && holder.get(root) === name && open.has(root);
}

/** The token of the build as it is now, and its digest. Throws when there is none. */
function readToken(platform: string, options: PlatformKeyOptions): { token: BuildToken; signIn: string } {
    const env = options.env ?? process.env;
    const token = resolveBuildToken({ env, sessionFile: options.sessionFile });
    if (token.accessToken === undefined) {
        // A token given in the variable is not what the client cocos-cli builds with. Say so to the one who set it.
        const ignored = token.source === 'sign-in' && isPlatformAccessTokenGiven(env)
            ? ` ${ACCESS_TOKEN_ENV} is set, and is read only for another client than ${token.clientId} (COCOS_OAUTH_CLIENT_ID).` : '';
        throw new PlatformKeyError(platform, token.source === 'environment' ? 'token-required' : 'sign-in-required',
            describeMissingBuildToken(token, `Building ${platform}`) + ignored);
    }
    return { token, signIn: buildTokenDigest(token.clientId, token.accessToken) };
}

function ask(root: string, platform: string, identity: PlatformKeyIdentity, token: BuildToken, signIn: string, load?: (file: string) => unknown): Promise<void> {
    const request = fetchPlatformKey(root, platform, identity, token, signIn, load).finally(() => pending.delete(root));
    pending.set(root, { signIn, request });
    return request;
}

async function fetchPlatformKey(root: string, platform: string, identity: PlatformKeyIdentity, token: BuildToken, signIn: string, load?: (file: string) => unknown): Promise<void> {
    let loader = open.get(root)?.loader;
    try {
        loader ??= loadPlatformLoader(root, load);
        // The loader drops the key it holds before it asks, also when the request then fails.
        open.delete(root);
        await loader.initialize({ accessToken: token.accessToken, environment: identity.environment });
    } catch (error) {
        throw describeFailure(platform, identity, token, error);
    }
    open.set(root, { loader, signIn, taken: false });
}

function hold(root: string, signIn: string, name: symbol): PlatformKeyHold {
    running.set(root, (running.get(root) ?? 0) + 1);
    holder.set(root, name);
    let released = false;
    return {
        signIn,
        run: (task) => holding.run(new Map(holding.getStore()).set(root, name), task),
        release() {
            if (released) {
                return;
            }
            released = true;
            const left = (running.get(root) ?? 1) - 1;
            if (left > 0) {
                running.set(root, left);
                return;
            }
            running.delete(root);
            if (holder.get(root) === name) {
                holder.delete(root);
            }
            wake(root);
        },
    };
}

/** Resolves when no task runs with the package any more. */
function ended(root: string): Promise<void> {
    return new Promise((resolve) => {
        const queue = waiting.get(root) ?? [];
        waiting.set(root, queue);
        queue.push(resolve);
    });
}

function wake(root: string): void {
    const queue = waiting.get(root);
    waiting.delete(root);
    queue?.forEach((resolve) => resolve());
}

function tellWaiting(platform: string, told: boolean): true {
    if (!told) {
        console.log(`Building ${platform} waits for the task that is running with this platform to end: its package holds one key at a time.`);
    }
    return true;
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
    holder.clear();
    for (const root of [...waiting.keys()]) {
        wake(root);
    }
    for (const [root, { loader }] of open) {
        open.delete(root);
        try {
            loader.close();
        } catch {
            // Keep closing the others.
        }
    }
}
