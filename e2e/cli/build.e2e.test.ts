import { cliRunner } from '../helpers/cli-runner';
import {
    createTestProject,
    checkPathExists,
    validateBuildOutput,
    E2E_TIMEOUTS
} from '../helpers/test-utils';
import { TestProject } from '../helpers/project-manager';
import { resolve, join } from 'path';
import { platform } from 'os';
import { writeJSON } from 'fs-extra';

function logCliFailure(context: string, result: { exitCode: number | null; stdout?: string; stderr?: string; error?: Error }) {
    if (result.exitCode === 0 && !result.error) {
        return;
    }

    console.error(`[${context}] exitCode=${result.exitCode}`);
    if (result.error) {
        console.error(`[${context}] error=${result.error.stack || result.error.message}`);
    }
    if (result.stdout) {
        console.error(`[${context}] stdout:\n${result.stdout}`);
    }
    if (result.stderr) {
        console.error(`[${context}] stderr:\n${result.stderr}`);
    }
}

describe('cocos build command', () => {
    let testProject: TestProject;
    let buildConfigPath: string;

    beforeAll(async () => {
        const fixtureProject = resolve(__dirname, '../../tests/fixtures/projects/asset-operation');
        testProject = await createTestProject(fixtureProject);
        // 一次性 CLI 构建没有常驻资源服务器，显式覆盖 fixture 中的服务器开关。
        buildConfigPath = join(testProject.path, 'e2e-build-config.json');
        await writeJSON(buildConfigPath, { useBuiltinServer: false });
    });

    afterAll(async () => {
        await testProject.cleanup();
    });

    describe('web-desktop platform', () => {
        test('should build web-desktop project successfully', async () => {
            const result = await cliRunner.build({
                project: testProject.path,
                platform: 'web-desktop',
                config: buildConfigPath,
            });
            logCliFailure('build web-desktop', result);

            // 验证构建成功
            expect(result.exitCode).toBe(0);
            expect(result.error).toBe(undefined);

            // 验证构建输出目录存在
            const buildPath = join(testProject.path, 'build', 'web-desktop-test');
            const buildExists = await checkPathExists(buildPath);
            expect(buildExists).toBe(true);

            // 验证构建产物
            const validation = await validateBuildOutput(buildPath);
            if (!validation.valid) {
                console.warn('Missing build files:', validation.missingFiles);
            }
        }, E2E_TIMEOUTS.BUILD_OPERATION);

        // test('should build with custom config file', async () => {
        //     // 创建自定义配置文件
        //     const configPath = join(testProject.path, 'build-config.json');
        //     writeJSONSync(configPath, {
        //         platform: 'web-desktop',
        //         dest: join(testProject.path, 'custom-build'),
        //     });

        //     const result = await cliRunner.run([
        //         'build',
        //         '--project', testProject.path,
        //         '--build-config', configPath,
        //     ]);

        //     expect(result.exitCode).toBe(0);

        //     // 验证自定义构建输出目录
        //     const buildExists = await checkPathExists(join(testProject.path, 'custom-build', 'web-desktop'));
        //     expect(buildExists).toBe(true);
        // }, E2E_TIMEOUTS.BUILD_OPERATION);

        // test('should use platform from command line to override config', async () => {
        //     // 创建配置文件（指定 web-mobile）
        //     const configPath = join(testProject.path, 'build-config-override.json');
        //     writeJSONSync(configPath, {
        //         platform: 'web-mobile',
        //     });

        //     // 命令行指定 web-desktop，应该覆盖配置文件
        //     const result = await cliRunner.run([
        //         'build',
        //         '--project', testProject.path,
        //         '--platform', 'web-desktop',
        //         '--build-config', configPath,
        //     ]);

        //     expect(result.exitCode).toBe(0);

        //     // 应该构建的是 web-desktop 而不是 web-mobile
        //     const buildPath = join(testProject.path, 'build', 'web-desktop');
        //     const buildExists = await checkPathExists(buildPath);
        //     expect(buildExists).toBe(true);
        // }, E2E_TIMEOUTS.BUILD_OPERATION);
    });

    if (platform() ===  'win32') {
        describe('windows platform', () => {
            test('should build windows project successfully', async () => {
                const result = await cliRunner.build({
                    project: testProject.path,
                    platform: 'windows',
                    config: buildConfigPath,
                });
                logCliFailure('build windows', result);
    
                expect(result.error).toBe(undefined);
                expect(result.exitCode).toBe(0);
    
                const buildPath = join(testProject.path, 'build', 'windows');
                const buildExists = await checkPathExists(buildPath);
                expect(buildExists).toBe(true);
            }, E2E_TIMEOUTS.BUILD_OPERATION);
        });
    }


    describe('build config file', () => {
        test('should fail when config file does not exist', async () => {
            const result = await cliRunner.run([
                'build',
                '--project', testProject.path,
                '--platform', 'web-desktop',
                '--build-config', '/non-existent/config.json',
            ]);

            expect(result.exitCode).not.toBe(0);
            expect(result.stderr || result.stdout).toMatch(/not exist/i);
        });
    });

    describe('error handling', () => {
        test('should fail with invalid platform', async () => {
            const result = await cliRunner.run([
                'build',
                '--project', testProject.path,
                '--platform', 'invalid-platform',
            ]);

            expect(result.exitCode).not.toBe(0);
        });

        test('should fail with invalid project path', async () => {
            const result = await cliRunner.run([
                'build',
                '--project', '/invalid/path/that/does/not/exist',
                '--platform', 'web-desktop',
            ]);

            // 应该返回非 0 的退出码
            expect(result.exitCode).not.toBe(0);
            // 错误信息应该提到路径问题
            expect(result.stderr || result.stdout).toMatch(/project|path|not found|does not exist/i);
        });

        test('should fail when required options are missing', async () => {
            const result = await cliRunner.run(['build']);

            // 应该返回非 0 的退出码
            expect(result.exitCode).not.toBe(0);
            // Commander.js 会输出 required option 的错误信息
            const output = result.stderr || result.stdout;
            expect(output).toMatch(/required|option.*--project/i);
        });
    });
});
