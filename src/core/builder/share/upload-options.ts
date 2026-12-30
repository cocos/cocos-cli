import { z } from 'zod';

export const uploadOptionsSchema = z.object({
    version: z.string().optional(),
    privateKeyPath: z.string().optional(),
    desc: z.string().optional(),
    robot: z.number().int().min(1).max(30).optional(),
    channel: z.number().int().min(1).max(24).optional(),
    email: z.string().trim().min(1).optional(),
    password: z.string().min(1).optional(),
    appId: z.string().trim().min(1).optional(),
    identityKeyPath: z.string().trim().min(1).optional(),
    credentialsPath: z.string().trim().min(1).optional(),
    chineseMainlandFlag: z.number().int().min(0).max(1).optional(),
});

const fieldsByPlatform = new Map<string, readonly string[]>([
    ['taobao-mini-game', ['version', 'appId']],
    ['wechatgame', ['version', 'desc', 'privateKeyPath', 'robot']],
    ['bytedance-mini-game', ['version', 'desc', 'channel', 'email', 'password']],
    ['alipay-mini-game', ['version', 'appId', 'identityKeyPath']],
    ['huawei-quick-game', ['appId', 'credentialsPath', 'chineseMainlandFlag']],
]);

export function isSinglePlatformUpload(platform: string) {
    return fieldsByPlatform.has(platform);
}

export function parseUploadOptions(platform: string, input: unknown) {
    const result = uploadOptionsSchema.safeParse(input);
    if (!result.success) {
        const issue = result.error.issues[0];
        throw new Error('Invalid upload option ' + issue.path.join('.') + ': ' + issue.message);
    }
    const options = result.data;
    const allowed = fieldsByPlatform.get(platform) ?? ['version', 'desc', 'privateKeyPath'];
    for (const [key, value] of Object.entries(options)) {
        if (value !== undefined && !allowed.includes(key)) {
            throw new Error('Unsupported upload option for ' + platform + ': ' + key);
        }
    }
    if (platform === 'bytedance-mini-game') {
        if ((options.email === undefined) !== (options.password === undefined)) {
            throw new Error('Upload email and password must be provided together.');
        }
        if (!options.version || !/^\d+\.\d+\.\d+$/.test(options.version)) {
            throw new Error('Douyin upload requires a three-part version (e.g. 1.0.0).');
        }
    }
    return options;
}
