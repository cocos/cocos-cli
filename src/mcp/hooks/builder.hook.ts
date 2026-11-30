import { z } from 'zod';
import { join, resolve } from 'path';
import { existsSync, readdirSync, readFileSync } from 'fs';
import { SchemaBuildBaseOption, SchemaKnownBuildOptions, SchemaOtherPlatformBuildOption } from '../../api/builder/schema';
import type { McpContribution } from '../contribution';

const KNOWN_BUILD_PLATFORMS = ['web-desktop', 'web-mobile', 'android', 'ios', 'windows', 'mac', 'ohos', 'harmonyos-next', 'google-play', 'huawei-agc'];

export class BuilderHook implements McpContribution {
    private dynamicPlatforms: string[] = [];

    constructor() {
        this.scanPlatformPackages();
    }

    /**
     * 扫描 packages/platforms 目录下的平台插件
     */
    private scanPlatformPackages() {
        const platforms: string[] = [];
        const platformsDir = resolve(__dirname, '../../../packages/platforms');

        if (!existsSync(platformsDir)) {
            this.dynamicPlatforms = platforms;
            return;
        }

        try {
            const dirs = readdirSync(platformsDir);
            for (const dir of dirs) {
                const pkgJsonPath = join(platformsDir, dir, 'package.json');
                if (existsSync(pkgJsonPath)) {
                    try {
                        const pkgContent = JSON.parse(readFileSync(pkgJsonPath, 'utf-8'));
                        // 检查是否是平台插件 (contributes.builder.register === true)
                        if (pkgContent?.contributes?.builder?.register === true) {
                            // 优先使用 contributes.builder.platform，如果没有则使用 package.name
                            const platformName = pkgContent.contributes.builder.platform || pkgContent.name;
                            if (platformName) {
                                platforms.push(platformName);
                            }
                        }
                    } catch (e) {
                        console.warn(`Failed to parse package.json for ${dir}:`, e);
                    }
                }
            }
        } catch (e) {
            console.error('Failed to scan platform packages:', e);
        }

        this.dynamicPlatforms = platforms;
    }

    public onRegisterParam(toolName: string, param: any, inputSchemaFields: Record<string, any>) {
        if (toolName !== 'builder-build') return;

        // 合并去重
        const allPlatforms = Array.from(new Set([...KNOWN_BUILD_PLATFORMS, ...this.dynamicPlatforms]));
        const platformDesc = `Platform Identifier (e.g., ${allPlatforms.join(', ')})`;

        if (param.name === 'options') {
            // 使用 z.object().passthrough() 而非 z.any()，确保转换出的 JSON Schema 带有 type: object，
            // 否则参数无 type，部分模型（如 Gemini）会降级成 string 并把对象 JSON.stringify 成字符串传入。
            // 详细校验仍延迟到执行阶段 onBeforeExecute 完成。
            const simpleSchema = z.object({})
                .passthrough()
                .optional()
                .describe('Build options (Detailed validation is deferred to execution)');
            inputSchemaFields[param.name] = simpleSchema;
            param.schema = simpleSchema;

        } else if (param.name === 'platform') {
            // 动态更新 platform 参数的描述，包含扫描到的平台
            const newPlatformSchema = param.schema.describe(platformDesc);
            inputSchemaFields[param.name] = newPlatformSchema;
            param.schema = newPlatformSchema;
        }
    }

    public onBeforeExecute(toolName: string, args: any) {
        if (toolName !== 'builder-build') return;

        if (!args.options) {
            args.options = {};
        }

        // 处理 configPath
        let options = args.options;
        if (options.configPath) {
            const configPath = options.configPath;
            if (existsSync(configPath)) {
                try {
                    const fileContent = JSON.parse(readFileSync(configPath, 'utf-8'));
                    // 合并配置，args.options 优先级高于配置文件
                    options = args.options = {
                        ...fileContent,
                        ...options
                    };

                    // 删除 configPath 字段
                    delete options.configPath;
                } catch (e) {
                    console.warn(`Failed to load config file: ${configPath}`, e);
                }
            }
        }

        if (typeof options === 'object') {
            if (!options.platform) {
                // 注入 platform
                options.platform = args.platform;
            }

            // sourceMaps exported by CocosEditor is a string, so need to convert it to boolean
            if (options.sourceMaps && typeof options.sourceMaps !== 'boolean') {
                if (options.sourceMaps === 'true') {
                    options.sourceMaps = true;
                } else if (options.sourceMaps === 'false') {
                    options.sourceMaps = false;
                }
            }
        }

        // 动态构建 SchemaBuildOption 并进行严格校验
        const dynamicPlatforms = new Set(this.dynamicPlatforms);
        if (typeof options.platform === 'string' && !KNOWN_BUILD_PLATFORMS.includes(options.platform)) {
            dynamicPlatforms.add(options.platform);
        }

        const dynamicSchemas = Array.from(dynamicPlatforms).filter(platform => !KNOWN_BUILD_PLATFORMS.includes(platform)).map(platform => {
            return SchemaBuildBaseOption.extend({
                platform: z.literal(platform).describe('Build platform'),
                packages: z.object({
                    [platform]: z.any().optional().describe(`${platform} platform specific configuration`)
                }).catchall(z.any()).optional().describe(`${platform} platform specific configuration`)
            }).describe(`${platform} complete build options`);
        });

        const newSchema = z.discriminatedUnion('platform', [
            ...SchemaKnownBuildOptions,
            ...dynamicSchemas,
            SchemaOtherPlatformBuildOption
        ] as any).default({});

        args.options = newSchema.parse(options);
    }

    public onValidationFailed(toolName: string, paramName: string, error: any) {
        if (toolName === 'builder-build') {
            throw new Error(`Parameter validation failed for ${paramName}: ${error instanceof Error ? error.message : String(error)}`);
        }
    }
}

export default BuilderHook;
