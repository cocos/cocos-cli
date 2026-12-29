import { InvalidArgumentError } from 'commander';
import chalk from 'chalk';
import { BaseCommand } from './base';
import { BuildExitCode } from '../core/builder/@types/protected';

function uploadInteger(min: number, max: number) {
    return (value: string) => {
        const number = Number(value);
        if (!/^\d+$/.test(value) || number < min || number > max) {
            throw new InvalidArgumentError('Expected an integer from ' + min + ' to ' + max + '.');
        }
        return number;
    };
}

function resolveAlias(value?: string, legacy?: string) {
    if (value !== undefined && legacy !== undefined && value !== legacy) {
        throw new Error('Conflicting values for an upload option and its legacy alias.');
    }
    return value ?? legacy;
}

/**
 * Upload command.
 */
export class UploadCommand extends BaseCommand {
    register(): void {
        this.program
            .command('upload')
            .description('Upload a built Cocos package')
            .requiredOption('-p, --platform <platform>', 'Target platform')
            .requiredOption('-d, --dest <path>', 'Destination path of the built project')
            .option('--upload-access-token <token>', 'Upload API access token (takes precedence over --access-token)')
            .option('--access-token <token>', 'Legacy alias for --upload-access-token')
            .option('--upload-version <version>', 'Upload version')
            .option('--upload-desc <description>', 'Upload description or change log')
            .option('--desc <description>', 'Legacy alias for --upload-desc')
            .option('--upload-private-key-path <path>', 'WeChat upload private key path')
            .option('--private-key-path <path>', 'Legacy alias for --upload-private-key-path')
            .option('--upload-robot <id>', 'WeChat CI robot (1-30)', uploadInteger(1, 30))
            .option('--upload-channel <id>', 'Douyin test channel (1-24)', uploadInteger(1, 24))
            .option('--upload-email <email>', 'Douyin login email')
            .option('--upload-password <password>', 'Douyin password (visible in process arguments)')
            .option('--upload-app-id <id>', 'Taobao, Alipay or Huawei application ID')
            .option('--upload-identity-key-path <path>', 'Alipay identity key JSON path')
            .option('--upload-credentials-path <path>', 'Huawei API credentials JSON path')
            .option('--upload-chinese-mainland-flag <flag>', 'Huawei mainland China distribution (0 or 1)', uploadInteger(0, 1))
            .action(async (options: any) => {
                try {
                    const { CocosAPI } = await import('../api/index');
                    const { platform, dest, accessToken } = options;
                    const fields = {
                        version: options.uploadVersion,
                        desc: resolveAlias(options.uploadDesc, options.desc),
                        privateKeyPath: resolveAlias(options.uploadPrivateKeyPath, options.privateKeyPath),
                        robot: options.uploadRobot,
                        channel: options.uploadChannel,
                        email: options.uploadEmail,
                        password: options.uploadPassword,
                        appId: options.uploadAppId,
                        identityKeyPath: options.uploadIdentityKeyPath,
                        credentialsPath: options.uploadCredentialsPath,
                        chineseMainlandFlag: options.uploadChineseMainlandFlag,
                    };
                    const entries = Object.entries(fields).filter(([, value]) => value !== undefined);
                    const uploadOptions = entries.length ? Object.fromEntries(entries) : undefined;
                    const result = await CocosAPI.uploadProject(platform, dest, options.uploadAccessToken ?? accessToken, uploadOptions);
                    if (result.code === BuildExitCode.BUILD_SUCCESS) {
                        console.log(chalk.green('Upload completed successfully!'));
                    } else {
                        console.error(chalk.red(result.reason || 'Upload failed!'));
                        process.exit(result.code);
                    }
                    process.exit(0);
                } catch (error) {
                    console.error(chalk.red('Failed to upload project:'), error);
                    process.exit(1);
                }
            });
    }
}

export default UploadCommand;
