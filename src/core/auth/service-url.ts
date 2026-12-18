/**
 * The addresses sign-in talks to carry the authorization code, the PKCE verifier and the tokens.
 * They must be https; plain http is accepted for this machine only, where a local service is being tried.
 */
export function isServiceUrl(value: string, allowLoopback = true): boolean {
    let url: URL;
    try {
        url = new URL(value);
    } catch {
        return false;
    }
    if (url.protocol === 'https:') {
        return true;
    }
    return allowLoopback && url.protocol === 'http:' && isLoopbackHost(url.hostname);
}

/** An address given by the user (an environment variable called `name`), or `fallback` when none is given. */
export function readServiceUrl(value: string | undefined, fallback: string, name: string): string {
    return trimSlash(readConfiguredUrl(value, fallback, name));
}

/** The same address as it was written: checked, and not changed beyond the spaces around it. */
export function readConfiguredUrl(value: string | undefined, fallback: string, name: string): string {
    const trimmed = value?.trim();
    if (!trimmed) {
        return fallback;
    }
    try {
        new URL(trimmed);
    } catch {
        throw new Error(`${name} is not a valid URL.`);
    }
    if (!isServiceUrl(trimmed)) {
        throw new Error(`${name} must use https (http is only allowed for loopback).`);
    }
    return trimmed;
}

export function isLoopbackUrl(value: string): boolean {
    try {
        return isLoopbackHost(new URL(value).hostname);
    } catch {
        return false;
    }
}

export function isLoopbackHost(hostname: string): boolean {
    const host = hostname.toLowerCase();
    return host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1';
}

export function trimSlash(value: string): string {
    return value.replace(/\/$/, '');
}
