import chalk from 'chalk';
import { BaseCommand } from './base';
import { defaultSessionFile, startLogin } from '../core/auth/oauth';

/**
 * Browser sign-in: OAuth 2.0 authorization code with PKCE and a loopback callback.
 * Each CLI client has a separate local session.
 * 待确认 / to confirm: the default service address, see src/core/auth/oauth.ts.
 *
 * There is no sign-out command yet. It comes with revocation at the authorization service;
 * until then the login is removed by deleting the corresponding session file under ~/.cocos-cli/.
 */
export class AuthCommand extends BaseCommand {
    register(): void {
        this.program
            .command('auth')
            .description('Sign in with the browser through a local OAuth callback (authorization code with PKCE). COCOS_AUTH_URL overrides the authorization service and may be the SUD login page or its /oauth prefix. COCOS_TOKEN_URL overrides the token endpoint when that is on another host. Uses COCOS_OAUTH_CLIENT_ID (default cocos-cli). The engine-free PinK SDK handles its own sign-in.')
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
