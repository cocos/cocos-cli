import { createHash } from 'crypto';
import { defaultSessionFile, readSession, resolveClientId, sessionClientId } from './oauth';

/** OpenPaaS reads this variable while the authorized task is running. */
export const ACCESS_TOKEN_ENV = 'OPENPAAS_ACCESS_TOKEN';

export interface BuildToken {
    clientId: string;
    source: 'sign-in' | 'pink';
    accessToken: string;
}

export type MissingBuildToken = { clientId: string; accessToken?: undefined; source: 'sign-in' } & (
    { missing: 'not-signed-in' | 'expired' } | { missing: 'other-client'; storedClientId: string }
);

export interface BuildTokenOptions {
    env?: NodeJS.ProcessEnv;
    sessionFile?: string;
    now?: number;
}

export function resolveBuildToken(options: BuildTokenOptions = {}): BuildToken | MissingBuildToken {
    const env = options.env ?? process.env;
    const clientId = resolveClientId(env);
    const session = readSession(options.sessionFile ?? defaultSessionFile(clientId));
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
    if (missing.missing === 'other-client') {
        return `${doing} needs a sign-in as client ${missing.clientId}; the stored one was made as ${missing.storedClientId}. Run cocos auth, then build again.`;
    }
    if (missing.missing === 'expired') {
        return `${doing} needs a sign-in, and the stored one has expired. Run cocos auth, then build again.`;
    }
    return `${doing} needs a sign-in. Run cocos auth, then build again.`;
}
