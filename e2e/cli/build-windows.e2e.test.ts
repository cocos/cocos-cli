import { cliRunner } from '../helpers/cli-runner';
import {
    createTestProject,
    checkPathExists,
    E2E_TIMEOUTS
} from '../helpers/test-utils';
import { TestProject } from '../helpers/project-manager';
import { resolve, join } from 'path';
import { platform } from 'os';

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

const describeWindows = platform() === 'win32' ? describe : describe.skip;

describeWindows('cocos build windows command', () => {
    let testProject: TestProject;

    beforeAll(async () => {
        const fixtureProject = resolve(__dirname, '../../tests/fixtures/projects/asset-operation');
        testProject = await createTestProject(fixtureProject);
    });

    afterAll(async () => {
        await testProject.cleanup();
    });

    test('should build windows project successfully', async () => {
        const result = await cliRunner.build({
            project: testProject.path,
            platform: 'windows',
        });
        logCliFailure('build windows', result);

        expect(result.error).toBe(undefined);
        expect(result.exitCode).toBe(0);

        const buildPath = join(testProject.path, 'build', 'windows');
        const buildExists = await checkPathExists(buildPath);
        expect(buildExists).toBe(true);
    }, E2E_TIMEOUTS.BUILD_OPERATION);
});
