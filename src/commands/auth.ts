import chalk from 'chalk';
import { BaseCommand } from './base';
import { defaultSessionFile, startLogin } from '../core/auth/oauth';

/**
 * Browser sign-in: OAuth 2.0 authorization code with PKCE and a loopback callback.
 * The client is cocos-cli unless COCOS_OAUTH_CLIENT_ID names another registered one.
 * 待确认 / to confirm: the default service address, see src/core/auth/oauth.ts.
 *
 * There is no sign-out command yet. It comes with revocation at the authorization service;
 * until then the login is removed by deleting the session file (~/.cocos-cli/auth.json).
 */
export class AuthCommand extends BaseCommand {
    register(): void {
        this.program
            .command('auth')
            .description('Sign in with the browser through a local OAuth callback (authorization code with PKCE). COCOS_AUTH_URL overrides the authorization service, COCOS_TOKEN_URL the address of its token endpoint when that is on another host, COCOS_OAUTH_CLIENT_ID the client to sign in as (cocos-cli without it).')
            .option('--timeout <seconds>', 'Seconds to wait for the browser callback', '180')
            .action(async (options: { timeout?: string }) => {
                try {
                    const timeoutSeconds = Number(options.timeout);
                    if (!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0) {
                        throw new Error('Timeout must be a positive number of seconds.');
                    }
                    await startLogin({
                        sessionFile: defaultSessionFile(),
                        timeoutMs: timeoutSeconds * 1000,
                    });
                    process.exit(0);
                } catch (error) {
                    console.error(chalk.red(error instanceof Error ? error.message : String(error)));
                    process.exit(1);
                }
            });
    }
}

export default AuthCommand;
