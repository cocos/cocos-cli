import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readPipelineSettings } from '../pipeline-settings';

describe('pipeline metadata from the selected engine', () => {
    let engine: string;
    let typesFile: string;
    let settingsFile: string;

    beforeEach(() => {
        engine = mkdtempSync(join(tmpdir(), 'pipeline-metadata-'));
        const dir = join(engine, 'editor/assets/default_renderpipeline');
        mkdirSync(dir, { recursive: true });
        typesFile = join(dir, 'builtin-pipeline-types.ts');
        settingsFile = join(dir, 'builtin-pipeline-settings.ts');
    });

    afterEach(() => rmSync(engine, { recursive: true, force: true }));

    test('follows reachable interfaces, factories, enums and accessor ranges without executing scripts', () => {
        mkdirSync(join(engine, 'cocos/gfx/base'), { recursive: true });
        const gfx = join(engine, 'cocos/gfx/base/define.ts');
        writeFileSync(gfx, 'export enum SampleCount { Low = 2, High = 8 }');
        writeFileSync(typesFile, `
            throw new Error('engine scripts must not execute');
            enum Filter { Smooth = 5, Sharp }
            interface Unused { unrelated: number }
            interface HBAO { strength: number; mode: Filter; texture: Texture2D | null }
            function makeHBAO() { return { strength: 2.5, mode: Filter.Sharp, texture: null }; }
            interface PipelineSettings { readonly ao: HBAO; sample: gfx.SampleCount; [name: string]: unknown }
            function makePipelineSettings() { return { ao: makeHBAO(), sample: SampleCount.High }; }
        `);
        writeFileSync(settingsFile, `
            class BuiltinPipelineSettings {
                @property({ range: [-1, 4, 0.5] })
                set amount(v: number) { this._settings.ao.strength = v; }
                @property({ type: CCInteger, min: 2, max: 8 })
                get samples() { return this._settings.sample; }
            }
        `);
        const result = readPipelineSettings(engine);
        expect(result).toMatchObject({
            status: 'ok',
            type: { fields: { ao: { fields: {
                mode: { kind: 'enum', symbols: { Smooth: 5, Sharp: 6 } },
                texture: { kind: 'class', cid: 'cc.Texture2D' },
            } } } },
            accessors: { amount: 'ao.strength', samples: 'sample' },
            ranges: { 'ao.strength': { min: -1, max: 4, step: 0.5 }, sample: { min: 2, max: 8, integer: true } },
        });
        expect(result.status === 'ok' && result.defaults).toEqual({ ao: { strength: 2.5, mode: 6, texture: null }, sample: 8 });
        expect(readPipelineSettings(engine)).toBe(result);
        writeFileSync(gfx, 'export enum SampleCount { Low = 2, High = 16 }');
        expect(readPipelineSettings(engine)).toMatchObject({ status: 'ok', defaults: { sample: 16 } });
    });

    test('unrecognized legacy members preserve sibling types and only statically known defaults', () => {
        writeFileSync(typesFile, `
            enum Mode { Custom = dynamic() }
            interface Extension { [key: string]: unknown }
            function makeExtension() { return {}; }
            interface Bloom { enabled: boolean; mode: Mode; extension: Extra | null; weights: number[] }
            function makeBloom() { return { enabled: true, mode: Mode.Custom, extension: null, weights: [1, 2] }; }
            interface PipelineSettings { bloom: Bloom; sample: gfx.SampleCount; extra: Extension; threshold: number }
            function makePipelineSettings() { return { bloom: makeBloom(), sample: SampleCount.Low, extra: makeExtension(), threshold: 0.8 }; }
        `);
        const result = readPipelineSettings(engine);
        expect(result).toMatchObject({
            status: 'ok',
            type: { fields: {
                bloom: { fields: {
                    enabled: { kind: 'primitive', name: 'boolean' },
                    mode: { kind: 'unknown' },
                    extension: { kind: 'unknown' },
                    weights: { kind: 'unknown' },
                } },
                sample: { kind: 'unknown' },
                extra: { kind: 'unknown' },
                threshold: { kind: 'primitive', name: 'number' },
            } },
        });
        expect(result.status === 'ok' && result.defaults).toEqual({
            bloom: { enabled: true, extension: null, weights: [1, 2] }, threshold: 0.8,
        });
    });

    test('prefers data-only schema and component exports over generated factories', () => {
        writeFileSync(typesFile, `
            export const pipelineSettingsComponent = {
                className: 'BuiltinPipelineSettings', storage: '_settings',
                passthrough: { preview: { field: '_preview', type: 'boolean', default: true } },
            } as const;
            export const pipelineSettingsSchema = {
                example: { fields: {
                    mode: { type: 'number', symbols: { Soft: 3, Hard: 5 }, default: 5 },
                    samples: { type: 'number', choices: [2, 8], default: 2 },
                    filter: { type: 'asset', asset: 'cc.Material', default: null },
                } },
                gain: { type: 'number', min: 1, max: 5, default: 3 },
            };
            export function makePipelineSettings() { return dynamicCall(); }
        `);
        expect(readPipelineSettings(engine)).toMatchObject({
            status: 'ok',
            passthrough: { preview: { field: '_preview', default: true } },
            type: { fields: { example: { fields: {
                mode: { kind: 'enum', symbols: { Soft: 3, Hard: 5 } },
                filter: { kind: 'class', cid: 'cc.Material' },
            } } } },
            defaults: { gain: 3, example: { mode: 5, samples: 2, filter: null } },
            ranges: { gain: { min: 1, max: 5 }, 'example.samples': { choices: [2, 8] } },
        });
    });

    test('missing, malformed and dynamic metadata degrade locally and recover on source change', () => {
        const unavailable = { status: 'unavailable', reason: expect.stringContaining('builtin-pipeline-types.ts') };
        expect(readPipelineSettings(engine)).toMatchObject(unavailable);
        writeFileSync(typesFile, 'interface PipelineSettings {');
        expect(readPipelineSettings(engine)).toMatchObject(unavailable);
        writeFileSync(typesFile, 'export const pipelineSettingsSchema = runCode();');
        expect(readPipelineSettings(engine)).toMatchObject(unavailable);
        writeFileSync(typesFile, "export const pipelineSettingsSchema = { mode: {type: 'boolean', default: true} };");
        expect(readPipelineSettings(engine)).toMatchObject({ status: 'ok', defaults: { mode: true } });
    });
});
