import { AsyncLocalStorage } from 'async_hooks';
import { existsSync } from 'fs';
import { join } from 'path';
import { ACCESS_TOKEN_ENV, buildTokenDigest, describeMissingBuildToken, resolveBuildToken, type BuildToken } from '../../auth/build-token';
import { bindPinkSession, isPlatformAccessTokenGiven } from './platform-token';

/**
 * Platform packages released with a server-managed key.
 *
 * Such a package carries its builder configuration and hooks encrypted, and no key. Its package.json names the
 * key in `cocosPlatformKey`, and its `loader/loader.cjs` fetches that key with the access token of the build:
 * `await loader.initialize({ accessToken, environment })` before the configuration or the hooks are loaded.
 * The request and the key stay inside the loader's native code; this program hands over the token and never
 * sees the key.
 *
 * Only the engine-free PinK SDK requests a host session. All other packages use OAuth, including the pink npm channel.
 *
 * Fetching the key is the authorization of the build: without a token the service accepts for this package,
 * the platform does not load, and what is built for it fails with one of the errors below. Every build asks
 * again, and a key the service no longer releases ends with the tasks that were running with it. PinK may prompt for
 * sign-in here. OAuth clients sign in separately with cocos auth.
 *
 * A package holds one key at a time: its loader drops the key it holds when it asks again. So one task runs
 * with a package at a time, together with what it starts itself (child platforms, later stages). Each task runs
 * with an authorization of its own, made with the token it then works with; a task that starts while another
 * one runs waits for it to end, and asks then.
 */
export interface PlatformKeyIdentity {
    releaseId: string;
    channelCode: string;
    /** Set by the engine-free PinK SDK packer, never inferred from the login channel alone. */
    auth?: 'pink';
    platformCode: string;
    environment: string;
}

export type PlatformKeyFailure =
    /** Missing or expired OAuth session. */
    | 'sign-in-required'
    /** PinK could not supply a session. */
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
export function readPlatformKeyIdentity(manifest: { cocosPlatformKey?: unknown; cocosPlatformTargets?: unknown; cocosPlatformAuth?: unknown }, platform: string, root?: string): PlatformKeyIdentity | undefined {
    const value = manifest.cocosPlatformKey;
    if (value === undefined) {
        // A single-host protected package can omit cocosPlatformTargets.
        if (manifest.cocosPlatformTargets !== undefined || manifest.cocosPlatformAuth !== undefined ||
            (root && existsSync(join(root, 'loader', 'loader.cjs')))) {
            throw new PlatformKeyError(platform, 'unsupported', `Platform ${platform} requires a remote-key package. Update the platform plugin.`);
        }
        return undefined;
    }
    const record = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
    if (!IDENTITY_FIELDS.every((field) => typeof record[field] === 'string' && record[field].trim()) || record.platformCode !== platform) {
        throw new PlatformKeyError(platform, 'unsupported', `The package of platform ${platform} names its key incompletely or for a different platform (cocosPlatformKey in its package.json).`);
    }
    const identity = Object.fromEntries(IDENTITY_FIELDS.map((field) => [field, record[field]])) as unknown as PlatformKeyIdentity;
    if (manifest.cocosPlatformAuth !== undefined) {
        if (manifest.cocosPlatformAuth !== 'pink' || identity.channelCode !== 'pink') {
            throw new PlatformKeyError(platform, 'unsupported', `Platform ${platform} has an invalid authentication mode for its key. Update the platform plugin.`);
        }
        identity.auth = 'pink';
    }
    return identity;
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
const pending = new Map<string, { signIn: string; request: Promise<BuildToken> }>();
/** How many tasks are running with the key of a package: one task, and the tasks it started itself. */
const running = new Map<string, number>();
/** Who waits for the tasks that run with a package to end. */
const waiting = new Map<string, Array<() => void>>();
/** The task that is running with a package, named by a value only it and what it starts know. */
const holder = new Map<string, { name: symbol; token?: BuildToken }>();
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
        const token = identity.auth === 'pink' ? await pinkToken(platform) : readToken(platform, identity, options);
        const signIn = buildTokenDigest(token.clientId, token.accessToken);
        const asking = pending.get(root);
        if (asking) {
            if (asking.signIn === signIn) {
                await asking.request;
                return;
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
        await ask(root, platform, identity, token, signIn, options.load);
        return;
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
        const current = holder.get(root)!;
        return hold(root, open.get(root)!.signIn, current.name, current.token);
    }
    for (let told = false; ;) {
        const token = identity.auth === 'pink' ? await pinkToken(platform) : readToken(platform, identity, options);
        const signIn = buildTokenDigest(token.clientId, token.accessToken);
        const asking = pending.get(root);
        if (asking) {
            // A cancelled PinK prompt must also stop callers waiting on that same login.
            if (token.source === 'pink' && asking.signIn === signIn) {
                await asking.request;
            } else {
                await asking.request.catch(() => undefined);
            }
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
            return hold(root, signIn, Symbol(platform), platform === 'openpaas' ? token : undefined);
        }
        const authorized = await ask(root, platform, identity, token, signIn, options.load);
        // PinK can issue a different token on each session lookup. Keep the one used to initialize the loader.
        if (authorized.source === 'pink' && !running.has(root) && !pending.has(root)) {
            const current = open.get(root);
            if (current && !current.taken && current.signIn === buildTokenDigest(authorized.clientId, authorized.accessToken)) {
                current.taken = true;
                return hold(root, current.signIn, Symbol(platform), platform === 'openpaas' ? authorized : undefined);
            }
        }
    }
}

/** Whether this is running inside the task that holds the key of the package. */
function isHeldHere(root: string): boolean {
    const name = holding.getStore()?.get(root);
    return name !== undefined && holder.get(root)?.name === name && open.has(root);
}

// Requests already in flight share one renewal, even if their 401s arrive at different times.
// Detach the round as soon as the prompt settles so a later build always consults the host.
interface PinkSignIn {
    lookup?: Promise<string>;
    renewal?: Promise<string>;
}
let pinkSignIn: PinkSignIn = {};

async function getPinkSession(force: boolean): Promise<string> {
    // Only an extension host provides vscode. OAuth builds must not load it.
    const { authentication } = require('vscode') as typeof import('vscode');
    const session = await authentication.getSession('pink', [], force ? { forceNewSession: true } : { createIfNone: true });
    const token = session?.accessToken?.trim();
    if (!token) throw new Error('No PinK session');
    return token;
}

async function pinkToken(platform: string, rejected?: PinkSignIn): Promise<BuildToken> {
    const round = rejected ?? pinkSignIn;
    try {
        if (rejected) {
            round.renewal ??= getPinkSession(true).finally(() => { pinkSignIn = {}; });
        }
        // A lookup started before the 401 can finish after the prompt. Its old token
        // must not supersede the new session or undo a cancellation.
        const request = round.renewal ?? (round.lookup ??= getPinkSession(false).finally(() => { round.lookup = undefined; }));
        let accessToken = await request;
        if (round.renewal && request !== round.renewal) {
            accessToken = await round.renewal;
        }
        return { clientId: 'pink', source: 'pink', accessToken };
    } catch {
        throw new PlatformKeyError(platform, 'token-required',
            `Building ${platform} requires a PinK session. Start the build from PinK and complete sign-in.`);
    }
}

function readToken(platform: string, identity: PlatformKeyIdentity, options: PlatformKeyOptions): BuildToken {
    const env = options.env ?? process.env;
    const token = resolveBuildToken({ env, sessionFile: options.sessionFile });
    if (token.clientId !== identity.channelCode) {
        throw new PlatformKeyError(platform, 'sign-in-required',
            `Platform ${platform} requires OAuth client ${identity.channelCode}. Check COCOS_OAUTH_CLIENT_ID and run cocos auth.`);
    }
    if (token.accessToken === undefined) {
        const ignored = isPlatformAccessTokenGiven(env) ? ` ${ACCESS_TOKEN_ENV} cannot replace OAuth sign-in.` : '';
        throw new PlatformKeyError(platform, 'sign-in-required', describeMissingBuildToken(token, `Building ${platform}`) + ignored);
    }
    return token;
}

function ask(root: string, platform: string, identity: PlatformKeyIdentity, token: BuildToken, signIn: string, load?: (file: string) => unknown): Promise<BuildToken> {
    const request = fetchPlatformKey(root, platform, identity, token, signIn, load).finally(() => pending.delete(root));
    pending.set(root, { signIn, request });
    return request;
}

async function fetchPlatformKey(root: string, platform: string, identity: PlatformKeyIdentity, token: BuildToken, signIn: string, load?: (file: string) => unknown): Promise<BuildToken> {
    let loader = open.get(root)?.loader;
    try {
        loader ??= loadPlatformLoader(root, load);
        // The loader drops the key it holds before it asks, also when the request then fails.
        open.delete(root);
        const round = token.source === 'pink' ? pinkSignIn : undefined;
        try {
            await loader.initialize({ accessToken: token.accessToken, environment: identity.environment });
        } catch (error) {
            if (!round || describeFailure(platform, identity, token, error).failure !== 'sign-in-rejected') {
                throw error;
            }
            // createIfNone may have reused a session the key service no longer accepts.
            token = await pinkToken(platform, round);
            signIn = buildTokenDigest(token.clientId, token.accessToken);
            await loader.initialize({ accessToken: token.accessToken, environment: identity.environment });
        }
    } catch (error) {
        if (error instanceof PlatformKeyError) throw error;
        throw describeFailure(platform, identity, token, error);
    }
    open.set(root, { loader, signIn, taken: false });
    return token;
}

function hold(root: string, signIn: string, name: symbol, token?: BuildToken): PlatformKeyHold {
    running.set(root, (running.get(root) ?? 0) + 1);
    holder.set(root, { name, token: token?.source === 'pink' ? token : undefined });
    let released = false;
    const key: PlatformKeyHold = {
        signIn,
        run: (task) => holding.run(new Map(holding.getStore()).set(root, name), task),
        release() {
            if (released) {
                return;
            }
            released = true;
            forgetSession?.();
            const left = (running.get(root) ?? 1) - 1;
            if (left > 0) {
                running.set(root, left);
                return;
            }
            running.delete(root);
            if (holder.get(root)?.name === name) {
                holder.delete(root);
            }
            wake(root);
        },
    };
    const forgetSession = token?.source === 'pink' ? bindPinkSession(key, token.accessToken) : undefined;
    return key;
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
    const held = token.source === 'pink' ? 'PinK session' : 'sign-in';
    const renew = token.source === 'pink' ? 'Sign in again in PinK, then build again.' : 'Run cocos auth, then build again.';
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
