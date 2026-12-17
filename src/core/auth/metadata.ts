import { isLoopbackUrl, isServiceUrl, trimSlash } from './service-url';

/** What the authorization service publishes about itself (RFC 8414), after the checks below. */
export interface ServiceMetadata {
    /** The service's issuer identifier, as the service spells it. */
    issuer: string;
    authorizationEndpoint: string;
    tokenEndpoint: string;
    revocationEndpoint?: string;
    /** The service says it puts `iss` on every authorization response (RFC 9207 §3). */
    issOnAuthorizationResponse: boolean;
}

/** For each metadata request. A service without metadata must not hold the sign-in up for long. */
export const METADATA_TIMEOUT_MS = 5_000;

const WELL_KNOWN = '/.well-known/oauth-authorization-server';

/**
 * RFC 8414 §3.1 puts the well-known part between the host and the path of the issuer.
 * Some deployments append it to the issuer instead, so that form is asked second.
 */
export function metadataUrls(authBase: string): string[] {
    const base = new URL(authBase);
    const path = trimSlash(base.pathname);
    const urls = [`${base.origin}${WELL_KNOWN}${path}`];
    if (path) {
        urls.push(`${base.origin}${path}${WELL_KNOWN}`);
    }
    return urls;
}

/**
 * The metadata of the service at `authBase`, or undefined when it publishes none that can be used.
 * Never throws: a service without metadata is signed in to through the configured paths.
 */
export async function discoverMetadata(
    authBase: string,
    fetchImpl: typeof fetch = fetch,
    timeoutMs: number = METADATA_TIMEOUT_MS,
): Promise<ServiceMetadata | undefined> {
    for (const url of metadataUrls(authBase)) {
        const document = await fetchDocument(url, fetchImpl, timeoutMs);
        const metadata = document && readMetadata(document, authBase);
        if (metadata) {
            return metadata;
        }
    }
    return undefined;
}

/** The checks a metadata document has to pass before anything in it is used. */
export function readMetadata(document: Record<string, unknown>, authBase: string): ServiceMetadata | undefined {
    const { issuer, authorization_endpoint: authorization, token_endpoint: token, revocation_endpoint: revocation } = document;
    // RFC 8414 §3.3: metadata that names another issuer than the one it was asked for must not be used.
    if (typeof issuer !== 'string' || trimSlash(issuer) !== trimSlash(authBase)) {
        return undefined;
    }
    // A service on the network may not send the code, the verifier or a token to plain http, loopback included.
    const allowLoopback = isLoopbackUrl(authBase);
    const usable = (value: unknown): value is string => typeof value === 'string' && isServiceUrl(value, allowLoopback);
    if (!usable(authorization) || !usable(token) || (revocation !== undefined && !usable(revocation))) {
        return undefined;
    }
    return {
        issuer,
        authorizationEndpoint: authorization,
        tokenEndpoint: token,
        ...(revocation ? { revocationEndpoint: revocation } : {}),
        issOnAuthorizationResponse: document.authorization_response_iss_parameter_supported === true,
    };
}

async function fetchDocument(url: string, fetchImpl: typeof fetch, timeoutMs: number): Promise<Record<string, unknown> | undefined> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const response = await fetchImpl(url, {
            method: 'GET',
            // The document is asked of the address it describes; one that redirects elsewhere is not it.
            redirect: 'error',
            headers: { Accept: 'application/json' },
            signal: controller.signal,
        });
        if (!response.ok) {
            return undefined;
        }
        const parsed: unknown = JSON.parse(await response.text());
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            return undefined;
        }
        return parsed as Record<string, unknown>;
    } catch {
        // No metadata here: not reachable, not JSON, a redirect, or too slow.
        return undefined;
    } finally {
        clearTimeout(timer);
    }
}
