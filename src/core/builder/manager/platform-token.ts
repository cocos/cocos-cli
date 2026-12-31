import { ACCESS_TOKEN_ENV, buildTokenDigest, resolveBuildToken } from '../../auth/build-token';
import type { PlatformKeyHold } from './platform-key';
import { OAUTH_CLIENT_ID, resolveClientId } from '../../auth/oauth';

/**
 * The access token the OpenPaaS platform works with.
 *
 * The platform plugin does not know where a sign-in is kept. It takes its token from the `accessToken` build
 * option, then from OPENPAAS_ACCESS_TOKEN. Hand over the authorized session for the task lifetime.
 *
 * It goes into the variable and not into the build options: the options are written to
 * cocos.compile.config.json in the build directory and to the build log.
 *
 * The stored sign-in is for the addresses the platform has built in. Where the project or the environment
 * names another upload address, the sign-in is not handed over, and the token for that address has to be given
 * in the variable.
 *
 * The variable belongs to the whole process, and tasks can run side by side (a server that builds on request).
 * So it is counted who holds the sign-in: it stays while a task that was given it runs, whatever else starts,
 * and a task with an upload address of its own never runs at the same time as one that holds the sign-in.
 *
 * A package with a server-managed key is built under an authorization: its key was asked for with the token of
 * the client (platform-key.ts). A conflicting token would have the platform act as another account than the one the
 * build was authorized for, and the task is refused. So is a task whose token is no longer the one its key was
 * asked for with. The token for an upload address of the project's own is the one exception: it is for another
 * service, and the token of the authorization never goes there.
 */
const TOKEN_PLATFORM = 'openpaas';
const UPLOAD_ADDRESS_ENV = 'OPENPAAS_UPLOAD_BASE_URL';

export interface PlatformTokenOptions {
    env?: NodeJS.ProcessEnv;
    sessionFile?: string;
    warn?: (message: string) => void;
    /** The authorization held for the lifetime of this task. */
    key?: PlatformKeyHold;
}

// PlatformKeyHold is public SDK API. Never put a session or a token accessor on the handle.
const pinkSessions = new WeakMap<PlatformKeyHold, string>();

export function bindPinkSession(key: PlatformKeyHold, token: string): () => void {
    pinkSessions.set(key, token);
    return () => { pinkSessions.delete(key); };
}

interface Handed {
    /** What this process put into the variable. */
    token?: string;
    /** Running tasks that were given the sign-in. */
    holders: number;
    /** Running tasks with an upload address of their own, which must not find the sign-in in the variable. */
    withheld: number;
}

const handedByEnv = new WeakMap<NodeJS.ProcessEnv, Handed>();

const nothingToRelease = () => undefined;

/** Whether OPENPAAS_ACCESS_TOKEN holds a token that someone else set, and not the sign-in this process put there for a running task. */
export function isPlatformAccessTokenGiven(env: NodeJS.ProcessEnv = process.env): boolean {
    const handed = handedByEnv.get(env);
    return Boolean(env[ACCESS_TOKEN_ENV]) && !(handed && handed.holders > 0 && env[ACCESS_TOKEN_ENV] === handed.token);
}

/**
 * Called where a task of `platform` starts to run, with the options of that platform (`packages[platform]`).
 * Returns what to call when the task has ended, however it ended. The tasks it starts in turn, its child
 * platforms and its next stages, run with what was decided here.
 *
 * Throws for a task with an upload address of its own while another task holds the sign-in: the plugin of this
 * task would find the sign-in in the variable and send it to that address.
 */
export function holdPlatformAccessToken(platform: string, packageOptions: Record<string, unknown> | undefined, options: PlatformTokenOptions = {}): () => void {
    const env = options.env ?? process.env;
    if (platform !== TOKEN_PLATFORM) {
        return nothingToRelease;
    }
    const authorized = options.key?.signIn;
    const pinkToken = options.key && pinkSessions.get(options.key);
    const clientId = pinkToken ? 'pink' : resolveClientId(env);
    const readToken = () => pinkToken ? { accessToken: pinkToken }
        : resolveBuildToken({ env, sessionFile: options.sessionFile });
    // Read the way the plugin reads it, by truthiness, so that nothing it takes as an address passes as "not set" here.
    const ownAddress = Boolean(packageOptions?.uploadBaseUrl || env[UPLOAD_ADDRESS_ENV]);
    /** Whether the build is authorized with this token. Asked only for a package with a server-managed key. */
    const isAuthorized = (token: string) => buildTokenDigest(clientId, token) === authorized;
    const changed = () => new Error(`The authorization of this build of ${platform} changed while its task was starting. Build again.`);
    if (clientId !== OAUTH_CLIENT_ID && authorized === undefined) {
        return nothingToRelease;
    }
    const handed = handedByEnv.get(env) ?? { holders: 0, withheld: 0 };
    handedByEnv.set(env, handed);
    const warn = (message: string) => {
        // console.warn is called on console: the CLI's console reads its own state there.
        if (options.warn) {
            options.warn(message);
        } else {
            console.warn(message);
        }
    };

    // Set by someone else, or given with the build: used as given. Read the way the plugin reads it, by
    // truthiness, so that nothing it takes as a token passes as "not set" here.
    const inVariable = isPlatformAccessTokenGiven(env);
    if (inVariable || packageOptions?.accessToken) {
        // What the plugin will take as its token: the option before the variable, as a string, trimmed.
        const given = String(packageOptions?.accessToken || env[ACCESS_TOKEN_ENV]).trim();
        if (authorized !== undefined && !ownAddress && !isAuthorized(given)) {
            const where = packageOptions?.accessToken ? 'the accessToken build option' : ACCESS_TOKEN_ENV;
            throw new Error(`This build of ${platform} is authorized with the active session (client ${clientId}), and ${where} gives ${platform} another token to work with: it would act as another account than the one the build is authorized for. Remove that token to use the session that authorized the build.`);
        }
        return nothingToRelease;
    }

    if (ownAddress) {
        if (handed.holders > 0) {
            throw new Error(`A task of ${platform} with an upload address of its own (uploadBaseUrl, ${UPLOAD_ADDRESS_ENV}) cannot run while another task of ${platform} works with the sign-in of this machine: the sign-in would be sent to that address. Run it after the other task has ended.`);
        }
        if (readToken().accessToken !== undefined) {
            warn(`The sign-in of this machine is not handed to ${platform}: its upload address is set by the project or the environment (uploadBaseUrl, ${UPLOAD_ADDRESS_ENV}), and the sign-in is only for the built-in addresses. Give the token for that address in ${ACCESS_TOKEN_ENV}.`);
        }
        handed.withheld++;
        return once(() => {
            handed.withheld--;
        });
    }

    const token = readToken();
    if (token.accessToken === undefined) {
        if (authorized !== undefined && handed.holders === 0) {
            throw changed();
        }
        // No sign-in to hand over. The platform reports the missing token where it needs one.
        return nothingToRelease;
    }
    if (handed.withheld > 0) {
        warn(`The sign-in of this machine is not handed to ${platform} now: another task of ${platform} with an upload address of its own is running, and the sign-in must not reach that address. Run this task after the other one has ended.`);
        return nothingToRelease;
    }
    if (handed.holders === 0) {
        if (authorized !== undefined && !isAuthorized(token.accessToken)) {
            throw changed();
        }
        env[ACCESS_TOKEN_ENV] = token.accessToken;
        handed.token = token.accessToken;
    } else if (authorized !== undefined && !isAuthorized(handed.token!)) {
        // The variable holds what the running task was given. A task with a key of its own does not start beside one (platform-key.ts).
        throw new Error(`Another task of ${platform} is working with another authorization than this one. Run this task after it has ended.`);
    }
    handed.holders++;
    return once(() => {
        handed.holders--;
        if (handed.holders > 0) {
            return;
        }
        // Changed from outside in the meantime: not what was put here, left alone.
        if (env[ACCESS_TOKEN_ENV] === handed.token) {
            delete env[ACCESS_TOKEN_ENV];
        }
        handed.token = undefined;
    });
}

function once(release: () => void): () => void {
    let released = false;
    return () => {
        if (!released) {
            released = true;
            release();
        }
    };
}
