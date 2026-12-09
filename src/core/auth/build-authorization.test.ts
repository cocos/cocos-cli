import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { CliInstall } from '../../entry/components';
import {
    AuthorizationUnavailableError,
    authorizePartnerBuild,
    BuildNotAuthorizedError,
    queryBuildAuthorization,
    SessionExpiredError,
} from './build-authorization';
import type { TokenSession } from './oauth';

const session: TokenSession = { access_token: 'at-1', refresh_token: 'rt-1', expire_at: 1 };
const apiBase = 'https://api.example.test';

function okResponse(platforms: unknown): Response {
    return new Response(JSON.stringify({ ret_code: 0, data: { platforms } }), { status: 200 });
}

describe('queryBuildAuthorization', () => {
    it('queries without a token when there is no session', async () => {
        const auth = await queryBuildAuthorization('partner-a', 'cocos', {
            apiBase, session: undefined,
            fetchImpl: async (_input, init) => {
                expect(new Headers(init?.headers).has('x-sud-at')).toBe(false);
                return okResponse(['openpaas']);
            },
        });
        expect(auth.platforms).toEqual(['openpaas']);
    });

    it('sends the partner and the token, and returns the allowed platforms', async () => {
        const auth = await queryBuildAuthorization('partner-a', 'cocos', {
            apiBase, session,
            fetchImpl: async (input, init) => {
                expect(String(input)).toBe(`${apiBase}/api/cli/support-platforms?partner=partner-a`);
                expect(init?.method).toBe('GET');
                expect(new Headers(init?.headers).get('x-sud-at')).toBe('at-1');
                expect(init?.body).toBeUndefined();
                return okResponse(['openpaas']);
            },
        });
        expect(auth.platforms).toEqual(['openpaas']);
    });

    it('encodes the partner and compares platform names in lower case', async () => {
        const auth = await queryBuildAuthorization('a&b c', 'cocos', {
            apiBase, session,
            fetchImpl: async input => {
                expect(new URL(String(input)).searchParams.get('partner')).toBe('a&b c');
                return okResponse(['OpenPaaS']);
            },
        });
        expect(auth.platforms).toEqual(['openpaas']);
    });

    it('treats a missing or non-string list as empty', async () => {
        await expect(queryBuildAuthorization('partner-a', 'cocos', { apiBase, session, fetchImpl: async () => okResponse(undefined) }))
            .resolves.toEqual({ platforms: [] });
        await expect(queryBuildAuthorization('partner-a', 'cocos', { apiBase, session, fetchImpl: async () => okResponse([1, 'openpaas', null]) }))
            .resolves.toEqual({ platforms: ['openpaas'] });
    });

    it('maps 401 to an expired session', async () => {
        await expect(queryBuildAuthorization('partner-a', 'cocos', { apiBase, session, fetchImpl: async () => new Response('', { status: 401 }) }))
            .rejects.toBeInstanceOf(SessionExpiredError);
    });

    it('gives no conclusion on 5xx, network errors, bad JSON, or ret_code', async () => {
        await expect(queryBuildAuthorization('partner-a', 'cocos', { apiBase, session, fetchImpl: async () => new Response('', { status: 500 }) }))
            .rejects.toBeInstanceOf(AuthorizationUnavailableError);
        await expect(queryBuildAuthorization('partner-a', 'cocos', { apiBase, session, fetchImpl: async () => { throw new Error('offline'); } }))
            .rejects.toBeInstanceOf(AuthorizationUnavailableError);
        await expect(queryBuildAuthorization('partner-a', 'cocos', { apiBase, session, fetchImpl: async () => new Response('not json', { status: 200 }) }))
            .rejects.toBeInstanceOf(AuthorizationUnavailableError);
        await expect(queryBuildAuthorization('partner-a', 'cocos', { apiBase, session, fetchImpl: async () => new Response(JSON.stringify({ ret_code: 1001 }), { status: 200 }) }))
            .rejects.toBeInstanceOf(AuthorizationUnavailableError);
    });

    it('says what went wrong instead of only the status code', async () => {
        const failure = (response: Response) =>
            queryBuildAuthorization('partner-a', 'cocos', { apiBase, session, fetchImpl: async () => response });
        await expect(failure(new Response('', { status: 404 })))
            .rejects.toThrow(`Build authorization failed: ${apiBase} does not offer build authorization yet (HTTP 404).`);
        await expect(failure(new Response('', { status: 403 }))).rejects.toThrow(`${apiBase} refused this account (HTTP 403).`);
        await expect(failure(new Response('', { status: 502 }))).rejects.toThrow('is not working (HTTP 502). Try again later.');
        await expect(failure(new Response(JSON.stringify({ ret_code: 1001, ret_msg: 'partner not found' }), { status: 200 })))
            .rejects.toThrow('rejected the request (ret_code 1001: partner not found).');
    });
});

describe('authorizePartnerBuild', () => {
    let directory: string;
    let install: CliInstall;

    const platformDir = (platform: string, dir: string) => {
        const root = join(directory, 'packages', 'platforms', dir);
        mkdirSync(root, { recursive: true });
        writeFileSync(join(root, 'package.json'), JSON.stringify({ contributes: { builder: { platform, register: true } } }));
        mkdirSync(join(directory, '.cli-components', 'components'), { recursive: true });
        writeFileSync(join(directory, '.cli-components', 'components', `platform-${dir}.json`), '{}');
    };
    const installed = (dir: string) =>
        existsSync(join(directory, 'packages', 'platforms', dir))
        && existsSync(join(directory, '.cli-components', 'components', `platform-${dir}.json`));

    beforeEach(() => {
        directory = mkdtempSync(join(tmpdir(), 'cocos-cli-auth-'));
        install = { managed: true, root: directory, cliVersion: '1.0.0', revision: 'sha256:abc', command: 'cocos' };
    });
    afterEach(() => rmSync(directory, { recursive: true, force: true }));

    it('does nothing for a non-partner platform', async () => {
        let called = false;
        await authorizePartnerBuild('web-mobile', install, { apiBase, session, fetchImpl: async () => { called = true; return okResponse([]); } });
        expect(called).toBe(false);
    });

    it('does nothing for a full SDK install', async () => {
        let called = false;
        await authorizePartnerBuild('openpaas', { ...install, managed: false }, { apiBase, session, fetchImpl: async () => { called = true; return okResponse([]); } });
        expect(called).toBe(false);
    });

    const env = { COCOS_PARTNER: 'partner-a' };
    const sentPartner = (input: unknown) => new URL(String(input)).searchParams.get('partner');

    it('sends the partner from COCOS_PARTNER', async () => {
        let partner: unknown;
        await authorizePartnerBuild('openpaas', install, {
            apiBase, session, env: { COCOS_PARTNER: ' partner-a ' },
            fetchImpl: async input => { partner = sentPartner(input); return okResponse(['openpaas']); },
        });
        expect(partner).toBe('partner-a');
    });

    it('allows the build and keeps the package when the platform is enabled', async () => {
        platformDir('openpaas', 'sudv2');
        await authorizePartnerBuild('openpaas', install, { apiBase, session, env, fetchImpl: async () => okResponse(['openpaas']) });
        expect(installed('sudv2')).toBe(true);
    });

    it('fails and deletes the package when the platform is not enabled', async () => {
        platformDir('openpaas', 'sudv2');
        await expect(authorizePartnerBuild('openpaas', install, { apiBase, session, env, fetchImpl: async () => okResponse([]) }))
            .rejects.toBeInstanceOf(BuildNotAuthorizedError);
        expect(installed('sudv2')).toBe(false);
    });

    it('sends an empty partner when COCOS_PARTNER is not set, and refuses without deleting', async () => {
        platformDir('openpaas', 'sudv2');
        let partner: unknown;
        const result = authorizePartnerBuild('openpaas', install, {
            apiBase, session, env: {},
            fetchImpl: async input => { partner = sentPartner(input); return okResponse([]); },
        });
        await expect(result).rejects.toThrow('COCOS_PARTNER is not set');
        expect(partner).toBe('');
        expect(installed('sudv2')).toBe(true);
    });

    it('adds the COCOS_PARTNER hint when the service rejects an empty partner', async () => {
        platformDir('openpaas', 'sudv2');
        const result = authorizePartnerBuild('openpaas', install, {
            apiBase, session, env: {},
            fetchImpl: async () => new Response(JSON.stringify({ ret_code: 1001 }), { status: 200 }),
        });
        await expect(result).rejects.toThrow(/^Build authorization for openpaas failed: .*\(ret_code 1001\)\. COCOS_PARTNER is not set/);
        expect(installed('sudv2')).toBe(true);
    });

    it('names the platform when the service gives no conclusion', async () => {
        await expect(authorizePartnerBuild('openpaas', install, { apiBase, session, env, fetchImpl: async () => new Response('', { status: 404 }) }))
            .rejects.toThrow(`Build authorization for openpaas failed: ${apiBase} does not offer build authorization yet (HTTP 404).`);
    });

    it('does not delete the package when the service gives no conclusion', async () => {
        platformDir('openpaas', 'sudv2');
        await expect(authorizePartnerBuild('openpaas', install, { apiBase, session, env, fetchImpl: async () => new Response('', { status: 500 }) }))
            .rejects.toBeInstanceOf(AuthorizationUnavailableError);
        expect(installed('sudv2')).toBe(true);
    });
});
