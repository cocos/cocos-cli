import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const mockHasOpen = jest.fn();
const mockRpcRequest = jest.fn();
const mockConvertAssets = jest.fn();
const mockRefreshAsset = jest.fn();

jest.mock('../src/core/scene', () => ({
    Scene: {
        hasOpen: (...args: unknown[]) => mockHasOpen(...args),
    },
}));

jest.mock('../src/core/scene/main-process/rpc', () => ({
    Rpc: {
        getInstance: () => ({
            request: (...args: unknown[]) => mockRpcRequest(...args),
        }),
    },
}));

jest.mock('../src/core/assets', () => ({
    assetManager: {
        refreshAsset: (...args: unknown[]) => mockRefreshAsset(...args),
    },
}));

jest.mock('../src/core/tscene', () => ({
    convertAssets: (...args: unknown[]) => mockConvertAssets(...args),
    validate: jest.fn(() => ({ status: 'ok', diagnostics: [], fixes: [] })),
    validateStrict: jest.fn(async () => ({ status: 'ok', diagnostics: [], fixes: [] })),
}));

jest.mock('../src/core/metadata', () => ({
    resolveEngineIdentity: () => ({ enginePath: '/fake/engine' }),
}));

import {
    LIVE_SCENE_AUTHORING_TOOLS,
    shouldExposeTsceneCustomTool,
} from '../src/mcp/project-mode';
import { createTsceneMcpTools } from '../src/mcp/tscene-tools';

describe('MCP tscene tool surface & tscene-convert dirty-scene guard', () => {
    const tempDirs: string[] = [];

    beforeEach(() => {
        jest.clearAllMocks();
        mockHasOpen.mockResolvedValue(false);
        mockRpcRequest.mockResolvedValue(false);
        mockConvertAssets.mockReturnValue({ status: 'ok', files: [], diagnostics: [] });
        mockRefreshAsset.mockResolvedValue(undefined);
    });

    afterAll(() => {
        for (const dir of tempDirs) {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    test('project-mode keeps query-current and query-all-component exposed in text mode and restricts custom tools to tscene-validate', () => {
        expect(LIVE_SCENE_AUTHORING_TOOLS.has('scene-query-current')).toBe(false);
        expect(LIVE_SCENE_AUTHORING_TOOLS.has('scene-query-all-component')).toBe(false);
        expect(LIVE_SCENE_AUTHORING_TOOLS.size).toBe(21);

        expect(shouldExposeTsceneCustomTool('tscene-validate', 'text')).toBe(true);
        expect(shouldExposeTsceneCustomTool('tscene-convert', 'text')).toBe(false);
        expect(shouldExposeTsceneCustomTool('tscene-validate', 'json')).toBe(false);
        expect(shouldExposeTsceneCustomTool('tscene-convert', 'json')).toBe(false);
    });

    test('tscene-convert refuses inPlace when open scene is dirty, allows dryRun, allows clean open scene, and proceeds when RPC unavailable', async () => {
        const proj = mkdtempSync(join(tmpdir(), 'cocos-mcp-convert-'));
        tempDirs.push(proj);
        mkdirSync(join(proj, 'assets'), { recursive: true });
        writeFileSync(join(proj, 'assets/Main.scene'), '[]', 'utf8');

        const tools = createTsceneMcpTools(proj);
        const convertTool = tools.find((t) => t.name === 'tscene-convert');
        expect(convertTool).toBeDefined();

        // 1) Open + dirty + inPlace + !dryRun -> refused before convertAssets runs
        mockHasOpen.mockResolvedValueOnce(true);
        mockRpcRequest.mockResolvedValueOnce(true);
        const blocked = await convertTool!.handler({ inPlace: true, dryRun: false, to: 'text' });
        expect(blocked.status).toBe('error');
        expect(String(blocked.message)).toMatch(/unsaved changes/i);
        expect(mockConvertAssets).not.toHaveBeenCalled();

        // 2) Open + dirty + inPlace + dryRun: true -> skips dirty guard and calls convertAssets
        const dryRes = await convertTool!.handler({ inPlace: true, dryRun: true, to: 'text' });
        expect(dryRes.status).toBe('ok');
        expect(mockHasOpen).toHaveBeenCalledTimes(1); // still only from the first call
        expect(mockConvertAssets).toHaveBeenCalledTimes(1);
        expect(mockRefreshAsset).not.toHaveBeenCalled();

        // 3) Open + clean + inPlace -> proceeds and refreshes assets if mutated
        mockHasOpen.mockResolvedValueOnce(true);
        mockRpcRequest.mockResolvedValueOnce(false);
        mockConvertAssets.mockReturnValueOnce({
            status: 'ok',
            files: [{ from: 'assets/Main.scene', to: 'assets/Main.tscene' }],
            diagnostics: [],
        });
        const cleanRes = await convertTool!.handler({ inPlace: true, dryRun: false, to: 'text' });
        expect(cleanRes.status).toBe('ok');
        expect(mockRefreshAsset).toHaveBeenCalledTimes(1);

        // 4) Standalone context (Scene.hasOpen throws) -> falls through cleanly
        mockHasOpen.mockRejectedValueOnce(new Error('Scene process not running'));
        const standaloneRes = await convertTool!.handler({ inPlace: true, dryRun: false, to: 'text' });
        expect(standaloneRes.status).toBe('ok');
        expect(mockConvertAssets).toHaveBeenCalledTimes(3);
    });
});
