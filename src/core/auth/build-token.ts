import { createHash } from 'crypto';
import { OAUTH_CLIENT_ID, defaultSessionFile, readSession, resolveClientId, sessionClientId } from './oauth';

/**
 * The access token a build acts with: the one the key of a protected platform package is asked for with, and
 * the one the OpenPaaS platform works with.
 *
 * Who holds it depends on the client (COCOS_OAUTH_CLIENT_ID). The client of this program, cocos-cli, signs in
 * on this machine, so its token is the stored sign-in. Any other client is a platform that runs this program
 * for its own users: it puts the token of the user it runs for into OPENPAAS_ACCESS_TOKEN, and a sign-in
 * stored on the machine is not looked at.
 *
 * Nothing here signs in or refreshes. A missing token comes back with its reason, and the caller decides.
 */
export const ACCESS_TOKEN_ENV = 'OPENPAAS_ACCESS_TOKEN';

export interface BuildToken {
    clientId: string;
    /** Where the token was read: the sign-in stored on this machine, or OPENPAAS_ACCESS_TOKEN. */
    source: 'sign-in' | 'environment';
    accessToken: string;
}

export type MissingBuildToken = { clientId: string; accessToken?: undefined } & (
    /** Another client than cocos-cli, and its platform did not set OPENPAAS_ACCESS_TOKEN. */
    | { source: 'environment'; missing: 'not-set' }
    | { source: 'sign-in'; missing: 'not-signed-in' | 'expired' }
    /** The stored sign-in was made as another client than cocos-cli. */
    | { source: 'sign-in'; missing: 'other-client'; storedClientId: string }
);

export interface BuildTokenOptions {
    env?: NodeJS.ProcessEnv;
    sessionFile?: string;
    now?: number;
}

export function resolveBuildToken(options: BuildTokenOptions = {}): BuildToken | MissingBuildToken {
    const env = options.env ?? process.env;
    const clientId = resolveClientId(env);
    if (clientId !== OAUTH_CLIENT_ID) {
        const accessToken = env[ACCESS_TOKEN_ENV]?.trim();
        return accessToken ? { clientId, source: 'environment', accessToken } : { clientId, source: 'environment', missing: 'not-set' };
    }
    const session = readSession(options.sessionFile ?? defaultSessionFile());
    if (!session) {
        return { clientId, source: 'sign-in', missing: 'not-signed-in' };
    }
    if (sessionClientId(session) !== clientId) {
        return { clientId, source: 'sign-in', missing: 'other-client', storedClientId: sessionClientId(session) };
    }
    if (session.expire_at <= (options.now ?? Date.now())) {
        return { clientId, source: 'sign-in', missing: 'expired' };
    }
    return { clientId, source: 'sign-in', accessToken: session.access_token };
}

/** Names a token of a client without keeping it: what is compared to tell whether two uses act with the same token. */
export function buildTokenDigest(clientId: string, accessToken: string): string {
    return createHash('sha256').update(clientId).update('\n').update(accessToken).digest('hex');
}

/** One sentence for the person or the agent who has to act, where `doing` is what needed the token: "Building openpaas". */
export function describeMissingBuildToken(missing: MissingBuildToken, doing: string): string {
    if (missing.source === 'environment') {
        return `${doing} as client ${missing.clientId} needs the access token its platform provides in ${ACCESS_TOKEN_ENV}, and the variable is not set.`;
    }
    if (missing.missing === 'other-client') {
        return `${doing} needs a sign-in as client ${missing.clientId}; the stored one was made as ${missing.storedClientId}. Run cocos auth, then build again.`;
    }
    if (missing.missing === 'expired') {
        return `${doing} needs a sign-in, and the stored one has expired. Run cocos auth, then build again.`;
    }
    return `${doing} needs a sign-in. Run cocos auth, then build again.`;
}
