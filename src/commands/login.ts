import chalk from 'chalk';
import { BaseCommand } from './base';
import { defaultSessionFile, runLogout, startLogin } from '../core/auth/oauth';

/**
 * Browser sign-in: OAuth 2.0 authorization code with PKCE and a loopback callback. The client id is fixed.
 * 待调试 / pending debugging against the deployed authorization service, see src/core/auth/oauth.ts.
 */
export class LoginCommand extends BaseCommand {
    register(): void {
        this.program
            .command('login')
            .description('Sign in with the browser through a local OAuth callback (authorization code with PKCE). COCOS_AUTH_URL overrides the authorization service, COCOS_TOKEN_URL the address of its token endpoint when that is on another host.')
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

        this.program
            .command('logout')
            .description('Remove the local CLI login')
            .action(() => {
                runLogout(defaultSessionFile());
                process.exit(0);
            });
    }
}

export default LoginCommand;
