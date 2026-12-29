import { isPerfSwitchEnabled, refreshPerfSwitchCache } from '../../base/perf-switches';
import {
    disposeShaderTypeCheckPool,
    getShaderTypeCheckPoolStats,
    prewarmShaderTypeCheckPool,
    runTypeChecksInPool,
} from '../effect-compiler/shader-type-check-pool';

const switchKey = 'COCOS_PERF_SHADER_POOL_PREWARM';
const VALID_VERT = '#version 100\nattribute vec3 a_position;\nvoid main() { gl_Position = vec4(a_position, 1.0); }';
const VALID_FRAG = '#version 100\nprecision mediump float;\nvoid main() { gl_FragColor = vec4(1.0); }';

describe('shaderPoolPrewarm pre-spawn shader link child pool', () => {
    let savedEnv: string | undefined;

    beforeEach(() => {
        savedEnv = process.env[switchKey];
        disposeShaderTypeCheckPool();
    });

    afterEach(() => {
        disposeShaderTypeCheckPool();
        if (savedEnv === undefined) delete process.env[switchKey];
        else process.env[switchKey] = savedEnv;
        refreshPerfSwitchCache();
    });

    it('is defaultEnabled: true in central governance and honors falsy env values', () => {
        delete process.env[switchKey];
        refreshPerfSwitchCache();
        expect(isPerfSwitchEnabled('shaderPoolPrewarm')).toBe(true);
        for (const falsy of ['0', 'false', 'off', 'no', ' OFF ']) {
            process.env[switchKey] = falsy;
            refreshPerfSwitchCache();
            expect(isPerfSwitchEnabled('shaderPoolPrewarm')).toBe(false);
        }
    });

    it('prewarm spawns live idle children and is idempotent until disposed', () => {
        disposeShaderTypeCheckPool();
        expect(getShaderTypeCheckPoolStats().liveChildren).toBe(0);
        const created1 = prewarmShaderTypeCheckPool();
        expect(created1).toBeGreaterThan(0);
        const liveAfter = getShaderTypeCheckPoolStats().liveChildren;
        expect(liveAfter).toBeGreaterThanOrEqual(created1);
        expect(liveAfter).toBeLessThanOrEqual(4);
        const created2 = prewarmShaderTypeCheckPool();
        expect(created2).toBe(0);
        expect(getShaderTypeCheckPoolStats().liveChildren).toBe(liveAfter);
        disposeShaderTypeCheckPool();
        expect(getShaderTypeCheckPoolStats().liveChildren).toBe(0);
    }, 30000);

    it('prewarmHold prevents 2s idle disposal before first job and pool serves jobs afterwards', async () => {
        prewarmShaderTypeCheckPool();
        const liveBefore = getShaderTypeCheckPoolStats().liveChildren;
        expect(liveBefore).toBeGreaterThan(0);
        await new Promise(resolve => setTimeout(resolve, 2300));
        expect(getShaderTypeCheckPoolStats().liveChildren).toBe(liveBefore);

        const results = await runTypeChecksInPool([{ vertFull: VALID_VERT, fragFull: VALID_FRAG }]);
        expect(results).toHaveLength(1);
        disposeShaderTypeCheckPool();
        expect(getShaderTypeCheckPoolStats().liveChildren).toBe(0);
    }, 30000);
});
