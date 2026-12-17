import chalk from 'chalk';
import { BaseCommand } from './base';
import { defaultSessionFile, runLogout, startLogin } from '../core/auth/oauth';

/**
 * Browser sign-in: OAuth 2.0 authorization code with PKCE and a loopback callback. The client id is fixed.
 * 待确认 / to confirm: the default service address, see src/core/auth/oauth.ts.
 *
 * `cocos auth` signs in, `cocos auth logout` signs out.
 */
export class AuthCommand extends BaseCommand {
    register(): void {
        const auth = this.program
            .command('auth')
            .description('Sign in with the browser through a local OAuth callback (authorization code with PKCE). COCOS_AUTH_URL overrides the authorization service, COCOS_TOKEN_URL the address of its token endpoint when that is on another host.')
            .option('--timeout <seconds>', 'Seconds to wait for the browser callback', '180')
            // A mistyped subcommand is an error. Without this it would be taken for an argument and start a sign-in.
            .allowExcessArguments(false)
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

        // Signing out is a subcommand: `cocos auth` alone signs in.
        auth.command('logout')
            .description('Remove the CLI login from this machine, after revoking it at the service where the service supports that')
            .action(async () => {
                try {
                    await runLogout(defaultSessionFile());
                    process.exit(0);
                } catch (error) {
                    console.error(chalk.red(error instanceof Error ? error.message : String(error)));
                    process.exit(1);
                }
            });
    }
}

export default AuthCommand;
