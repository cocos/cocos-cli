jest.mock('../main-process/scene-worker', () => ({ sceneWorker: {} }));
jest.mock('../main-process/rpc', () => ({ Rpc: {} }));

import {
    DEFAULT_SCENE_IDLE_MS,
    ISceneWorkerPolicyContext,
    ISceneWorkerPolicyInput,
    MAX_SCENE_IDLE_MS,
    parseSceneWorkerPolicyInput,
    resolveSceneWorkerPolicy,
} from '../main-process/lifecycle';

const TEXT: ISceneWorkerPolicyContext = { projectFormat: 'text', customProvider: false };
const JSON_PROJECT: ISceneWorkerPolicyContext = { projectFormat: 'json', customProvider: false };
const resolve = (input: ISceneWorkerPolicyInput, context: ISceneWorkerPolicyContext, env: NodeJS.ProcessEnv = {}) =>
    resolveSceneWorkerPolicy(input, context, env);

describe('scene worker policy', () => {
    describe('auto (the default)', () => {
        it('starts the worker on demand for a text project with no shared session and no host runtime', () => {
            expect(resolve({}, TEXT)).toEqual({ requested: 'auto', mode: 'lazy', idleMs: DEFAULT_SCENE_IDLE_MS });
            expect(DEFAULT_SCENE_IDLE_MS).toBe(180_000);
        });

        it.each<[string, ISceneWorkerPolicyInput, ISceneWorkerPolicyContext]>([
            ['a JSON project', {}, JSON_PROJECT],
            ['a shared session requested at startup', { sharedSession: true }, TEXT],
            ['a host scene runtime', {}, { projectFormat: 'text', customProvider: true }],
            ['a JSON project with a shared session and a host runtime', { sharedSession: true }, { projectFormat: 'json', customProvider: true }],
        ])('keeps the always-on worker for %s', (_name, input, context) => {
            expect(resolve(input, context)).toEqual({ requested: 'auto', mode: 'eager', idleMs: 0 });
        });

        it('applies the idle time to an on-demand worker only', () => {
            expect(resolve({ idleMs: 2000 }, TEXT)).toEqual({ requested: 'auto', mode: 'lazy', idleMs: 2000 });
            expect(resolve({}, TEXT, { COCOS_SCENE_IDLE_MS: '2000' })).toEqual({ requested: 'auto', mode: 'lazy', idleMs: 2000 });
            expect(resolve({ idleMs: 0 }, TEXT)).toEqual({ requested: 'auto', mode: 'lazy', idleMs: 0 });
            // A worker that auto decided to keep is never reclaimed, whatever the idle time says.
            expect(resolve({ idleMs: 2000 }, JSON_PROJECT)).toEqual({ requested: 'auto', mode: 'eager', idleMs: 0 });
            expect(resolve({}, JSON_PROJECT, { COCOS_SCENE_IDLE_MS: '2000' })).toEqual({ requested: 'auto', mode: 'eager', idleMs: 0 });
            expect(resolve({ sharedSession: true }, TEXT, { COCOS_SCENE_IDLE_MS: '2000' })).toEqual({ requested: 'auto', mode: 'eager', idleMs: 0 });
        });

        it('is what an empty flag and an empty variable mean', () => {
            expect(resolve({ mode: '' }, TEXT, { COCOS_SCENE_WORKER: '  ', COCOS_SCENE_IDLE_MS: '' }))
                .toEqual({ requested: 'auto', mode: 'lazy', idleMs: DEFAULT_SCENE_IDLE_MS });
            expect(resolve({ mode: 'AUTO' }, JSON_PROJECT)).toEqual({ requested: 'auto', mode: 'eager', idleMs: 0 });
        });
    });

    describe('explicit modes', () => {
        it.each([TEXT, JSON_PROJECT, { projectFormat: 'text', customProvider: true } as ISceneWorkerPolicyContext])(
            'eager and lazy do not depend on the project (%o)', (context) => {
                expect(resolve({ mode: 'eager' }, context)).toEqual({ requested: 'eager', mode: 'eager', idleMs: 0 });
                expect(resolve({ mode: 'lazy' }, context)).toEqual({ requested: 'lazy', mode: 'lazy', idleMs: DEFAULT_SCENE_IDLE_MS });
                expect(resolve({ mode: 'lazy', sharedSession: true }, context)).toEqual({ requested: 'lazy', mode: 'lazy', idleMs: DEFAULT_SCENE_IDLE_MS });
            });

        it('honours an idle time for either explicit mode', () => {
            expect(resolve({ mode: 'eager', idleMs: 5000 }, JSON_PROJECT)).toEqual({ requested: 'eager', mode: 'eager', idleMs: 5000 });
            expect(resolve({ mode: 'lazy', idleMs: '0' }, TEXT)).toEqual({ requested: 'lazy', mode: 'lazy', idleMs: 0 });
        });

        it('reads COCOS_SCENE_WORKER and COCOS_SCENE_IDLE_MS; the flags win', () => {
            expect(resolve({}, JSON_PROJECT, { COCOS_SCENE_WORKER: 'LAZY', COCOS_SCENE_IDLE_MS: '5000' }))
                .toEqual({ requested: 'lazy', mode: 'lazy', idleMs: 5000 });
            expect(resolve({}, TEXT, { COCOS_SCENE_WORKER: ' eager ' })).toEqual({ requested: 'eager', mode: 'eager', idleMs: 0 });
            expect(resolve({ mode: 'eager', idleMs: '0' }, TEXT, { COCOS_SCENE_WORKER: 'lazy', COCOS_SCENE_IDLE_MS: '9' }))
                .toEqual({ requested: 'eager', mode: 'eager', idleMs: 0 });
            expect(resolve({ mode: 'auto' }, JSON_PROJECT, { COCOS_SCENE_WORKER: 'lazy' }))
                .toEqual({ requested: 'auto', mode: 'eager', idleMs: 0 });
        });

        it('defaults to the process environment', () => {
            const previous = { worker: process.env.COCOS_SCENE_WORKER, idle: process.env.COCOS_SCENE_IDLE_MS };
            process.env.COCOS_SCENE_WORKER = 'lazy';
            process.env.COCOS_SCENE_IDLE_MS = '1234';
            try {
                expect(resolveSceneWorkerPolicy({}, JSON_PROJECT)).toEqual({ requested: 'lazy', mode: 'lazy', idleMs: 1234 });
            } finally {
                if (previous.worker === undefined) delete process.env.COCOS_SCENE_WORKER; else process.env.COCOS_SCENE_WORKER = previous.worker;
                if (previous.idle === undefined) delete process.env.COCOS_SCENE_IDLE_MS; else process.env.COCOS_SCENE_IDLE_MS = previous.idle;
            }
        });
    });

    describe('invalid values', () => {
        it.each(['sometimes', 'true', 'eager,lazy', '1'])('rejects the mode %j from the flag and from the variable', (mode) => {
            expect(() => resolve({ mode }, TEXT)).toThrow(/auto, eager or lazy/);
            expect(() => resolve({}, TEXT, { COCOS_SCENE_WORKER: mode })).toThrow(/auto, eager or lazy/);
            expect(() => resolve({ mode }, TEXT)).toThrow(JSON.stringify(mode));
        });

        it.each(['-1', 'soon', '1.5', '1e3', '0x10', '9007199254740993', -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
            'rejects the idle time %p', (idleMs) => {
                expect(() => resolve({ mode: 'lazy', idleMs }, TEXT)).toThrow(/non-negative integer/);
                expect(() => resolve({ mode: 'lazy' }, TEXT, { COCOS_SCENE_IDLE_MS: String(idleMs) })).toThrow(/non-negative integer/);
            });

        it.each(['2147483648', 2_147_483_648, '4294967296', Number.MAX_SAFE_INTEGER])(
            'rejects the idle time %p, which no timer can wait for', (idleMs) => {
                expect(MAX_SCENE_IDLE_MS).toBe(2 ** 31 - 1);
                expect(() => resolve({ mode: 'lazy', idleMs }, TEXT)).toThrow(/at most 2147483647 ms/);
                expect(() => resolve({ mode: 'lazy' }, TEXT, { COCOS_SCENE_IDLE_MS: String(idleMs) })).toThrow(/at most 2147483647 ms/);
                expect(() => resolve({ mode: 'lazy', idleMs }, TEXT)).toThrow(JSON.stringify(String(idleMs)));
                // Also where the idle time would not be used, and before the project is known.
                expect(() => resolve({ idleMs }, JSON_PROJECT)).toThrow(/--scene-idle-ms \/ COCOS_SCENE_IDLE_MS/);
                expect(() => parseSceneWorkerPolicyInput({ idleMs }, {})).toThrow(/at most 2147483647 ms/);
            });

        it('accepts the longest idle time a timer can wait for, and no timer overflows on it', async () => {
            expect(resolve({ mode: 'lazy', idleMs: MAX_SCENE_IDLE_MS }, TEXT)).toEqual({ requested: 'lazy', mode: 'lazy', idleMs: MAX_SCENE_IDLE_MS });
            expect(resolve({ mode: 'eager' }, JSON_PROJECT, { COCOS_SCENE_IDLE_MS: '2147483647' })).toEqual({ requested: 'eager', mode: 'eager', idleMs: MAX_SCENE_IDLE_MS });
            const warnings: Error[] = [];
            const onWarning = (warning: Error) => warnings.push(warning);
            process.on('warning', onWarning);
            try {
                clearTimeout(setTimeout(() => undefined, MAX_SCENE_IDLE_MS));
                await new Promise(resolve => setImmediate(resolve));
            } finally {
                process.off('warning', onWarning);
            }
            expect(warnings.filter(warning => warning.name === 'TimeoutOverflowWarning')).toEqual([]);
        });

        it('rejects a bad idle time even where it would not be used', () => {
            expect(() => resolve({ idleMs: 'soon' }, JSON_PROJECT)).toThrow(/non-negative integer/);
            expect(() => resolve({ mode: 'eager' }, JSON_PROJECT, { COCOS_SCENE_IDLE_MS: '-5' })).toThrow(/non-negative integer/);
        });

        it('can be checked before the project is known', () => {
            expect(parseSceneWorkerPolicyInput({}, {})).toEqual({ requested: 'auto', idleMs: undefined });
            expect(parseSceneWorkerPolicyInput({ mode: 'Lazy', idleMs: ' 250 ' }, {})).toEqual({ requested: 'lazy', idleMs: 250 });
            expect(() => parseSceneWorkerPolicyInput({ mode: 'off' }, {})).toThrow(/--scene-worker \/ COCOS_SCENE_WORKER/);
            expect(() => parseSceneWorkerPolicyInput({ idleMs: 'x' }, {})).toThrow(/--scene-idle-ms \/ COCOS_SCENE_IDLE_MS/);
        });
    });
});
