import chalk from 'chalk';
import { BaseCommand } from './base';
import { defaultSessionFile, resolveOAuthEnv, runLogout, runWhoami, startLogin } from '../core/auth/oauth';

/**
 * Local OAuth login. The channel is fixed to cocos_cli.
 */
export class LoginCommand extends BaseCommand {
    register(): void {
        this.program
            .command('login')
            .description('Sign in through a local OAuth callback (channel cocos_cli)')
            .option('--env <env>', 'Auth environment: dev, fat, or prod', 'prod')
            .option('--timeout <seconds>', 'Seconds to wait for the browser callback', '180')
            .action(async (options: { env?: string; timeout?: string }) => {
                try {
                    const env = resolveOAuthEnv(options.env);
                    const timeoutSeconds = Number(options.timeout);
                    if (!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0) {
                        throw new Error('Timeout must be a positive number of seconds.');
                    }
                    await startLogin({
                        env,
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

        this.program
            .command('whoami')
            .description('Show the current CLI login')
            .action(async () => {
                try {
                    await runWhoami({ sessionFile: defaultSessionFile() });
                    process.exit(0);
                } catch (error) {
                    console.error(chalk.red(error instanceof Error ? error.message : String(error)));
                    process.exit(1);
                }
            });
    }
}

export default LoginCommand;
