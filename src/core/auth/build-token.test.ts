import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { describeMissingBuildToken, resolveBuildToken, type MissingBuildToken } from './build-token';
import { writeSession } from './oauth';

describe('the access token a build acts with', () => {
    let directory: string;
    let sessionFile: string;
    const NOW = 1_800_000_000_000;
    const resolve = (env: Record<string, string>) => resolveBuildToken({ env: env as NodeJS.ProcessEnv, sessionFile, now: NOW });
    const missing = (env: Record<string, string>) => {
        const result = resolve(env);
        expect(result.accessToken).toBeUndefined();
        return result as MissingBuildToken;
    };

    beforeEach(() => {
        directory = mkdtempSync(join(tmpdir(), 'build-token-'));
        sessionFile = join(directory, 'auth.json');
    });

    afterEach(() => {
        rmSync(directory, { recursive: true, force: true });
    });

    describe('for the client cocos-cli', () => {
        it('is the sign-in stored on this machine, whatever OPENPAAS_ACCESS_TOKEN holds', () => {
            writeSession(sessionFile, { access_token: 'stored', expire_at: NOW + 1 });
            expect(resolve({ OPENPAAS_ACCESS_TOKEN: 'from-the-environment' })).toEqual({ clientId: 'cocos-cli', source: 'sign-in', accessToken: 'stored' });
            expect(resolve({ COCOS_OAUTH_CLIENT_ID: 'cocos-cli' })).toMatchObject({ source: 'sign-in', accessToken: 'stored' });
        });

        it('is missing without a sign-in, and the variable does not stand in for one', () => {
            const result = missing({ OPENPAAS_ACCESS_TOKEN: 'from-the-environment' });
            expect(result).toEqual({ clientId: 'cocos-cli', source: 'sign-in', missing: 'not-signed-in' });
            expect(describeMissingBuildToken(result, 'Building openpaas')).toBe('Building openpaas needs a sign-in. Run cocos auth, then build again.');
        });

        it('is missing once the sign-in has expired', () => {
            writeSession(sessionFile, { access_token: 'stored', expire_at: NOW });
            const result = missing({});
            expect(result).toMatchObject({ source: 'sign-in', missing: 'expired' });
            expect(describeMissingBuildToken(result, 'Building openpaas')).toBe('Building openpaas needs a sign-in, and the stored one has expired. Run cocos auth, then build again.');
        });

        it('is missing when the stored sign-in was made as another client', () => {
            writeSession(sessionFile, { access_token: 'stored', expire_at: NOW + 1, client_id: 'partner' });
            const result = missing({});
            expect(result).toEqual({ clientId: 'cocos-cli', source: 'sign-in', missing: 'other-client', storedClientId: 'partner' });
            expect(describeMissingBuildToken(result, 'Building openpaas'))
                .toBe('Building openpaas needs a sign-in as client cocos-cli; the stored one was made as partner. Run cocos auth, then build again.');
        });
    });

    describe('for any other client', () => {
        const env = { COCOS_OAUTH_CLIENT_ID: 'partner' };

        it('is what its platform put into OPENPAAS_ACCESS_TOKEN, and a sign-in on the machine is not looked at', () => {
            writeSession(sessionFile, { access_token: 'stored', expire_at: NOW + 1, client_id: 'partner' });
            expect(resolve({ ...env, OPENPAAS_ACCESS_TOKEN: ' provided ' })).toEqual({ clientId: 'partner', source: 'environment', accessToken: 'provided' });
        });

        it('is missing when the variable is not set or empty, also with a sign-in of that client on the machine', () => {
            writeSession(sessionFile, { access_token: 'stored', expire_at: NOW + 1, client_id: 'partner' });
            for (const value of [undefined, '', '  ']) {
                const result = missing(value === undefined ? env : { ...env, OPENPAAS_ACCESS_TOKEN: value });
                expect(result).toEqual({ clientId: 'partner', source: 'environment', missing: 'not-set' });
                expect(describeMissingBuildToken(result, 'Building openpaas'))
                    .toBe('Building openpaas as client partner needs the access token its platform provides in OPENPAAS_ACCESS_TOKEN, and the variable is not set.');
            }
        });

        it('does not read another variable in its place', () => {
            expect(missing({ ...env, SUD_ACCESS_TOKEN: 'old-name', ACCESS_TOKEN: 'bare-name' }).missing).toBe('not-set');
        });
    });
});
