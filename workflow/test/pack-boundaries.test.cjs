/* eslint-disable @typescript-eslint/no-require-imports */
/* global require, process, __dirname */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { allowedDependencies, analyze, compareWithBaseline, toBaseline } = require('../check-pack-boundaries.cjs');

const packs = {
    kernel: { deps: [], paths: ['src/cli.ts'] },
    backend: { deps: ['kernel'], paths: ['src/core/base/'] },
    builder: { deps: ['backend'], paths: ['src/core/builder/'] },
    android: { deps: ['builder'], paths: ['src/core/builder/platforms/android/'] },
};

function fixture(t, files) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pack-boundaries-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    for (const [file, content] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
        fs.writeFileSync(path.join(root, file), content);
    }
    return root;
}

test('dependencies are transitive and cycles are rejected', () => {
    assert.deepEqual([...allowedDependencies(packs).android].sort(), ['backend', 'builder', 'kernel']);
    assert.throws(() => allowedDependencies({ a: { deps: ['b'], paths: [] }, b: { deps: ['a'], paths: [] } }), /cycle/);
});

test('only runtime references against the declared direction are violations', (t) => {
    const root = fixture(t, {
        'src/cli.ts': 'export const version = 1;',
        'src/core/base/index.ts': [
            'import { version } from "../../cli";',                 // 允许：backend 依赖 kernel
            'import type { Options } from "../builder/options";',  // 只是类型，不算
            'export async function load() { return import("../builder/index"); }', // 越界：动态引用
            'export const hooks = require("../builder/platforms/android/hooks.js");', // 越界：.js 后缀指向 .ts
            'export { version };',
        ].join('\n'),
        'src/core/builder/index.ts': 'import "./platforms/android/hooks"; export {};',
        'src/core/builder/options.ts': 'export interface Options { name: string }',
        'src/core/builder/platforms/android/hooks.ts': 'import "../../index"; import "../../../base/index"; export {};',
        'src/core/builder/platforms/android/dist/view.js': 'require("../../../../../cli");',
        'src/core/builder/test/build.spec.ts': 'import "../platforms/android/hooks";',
    });
    const result = analyze(root, { packs });
    assert.equal(result.files, 5);
    assert.deepEqual(result.unmapped, []);
    assert.deepEqual(toBaseline(result.violations), {
        'backend -> android': ['src/core/base/index.ts -> src/core/builder/platforms/android/hooks.ts'],
        'backend -> builder': ['src/core/base/index.ts -> src/core/builder/index.ts'],
        'builder -> android': ['src/core/builder/index.ts -> src/core/builder/platforms/android/hooks.ts'],
    });
});

test('modules loaded by pack name may go against the direction but must match the catalog', (t) => {
    const root = fixture(t, {
        'src/cli.ts': [
            'declare function importPackModule<T>(pack: string, module: string): Promise<T>;',
            'declare function requirePackModule<T>(pack: string, module: string): T;',
            'const name = "builder";',
            'export const loaded = [',
            '    importPackModule<typeof import("./core/builder/index")>("builder", "core/builder/index"),', // 允许：kernel 按包名加载 builder
            '    requirePackModule("builder", "core/builder"),',                  // 允许：目录指向 index
            '    importPackModule("builder", "core/builder/platforms/android/hooks"),', // 模块属于 android
            '    importPackModule("builder", "core/builder/missing"),',           // 模块不存在
            '    importPackModule("unknown", "core/builder/index"),',             // 包不存在
            '    importPackModule(name, "core/builder/index"),',                  // 包名不是字面量
            '];',
        ].join('\n'),
        'src/core/builder/index.ts': 'export {};',
        'src/core/builder/platforms/android/hooks.ts': 'export {};',
    });
    const result = analyze(root, { packs: { ...packs, builder: { ...packs.builder, entry: 'core/base/pack' } } });
    assert.deepEqual(result.violations, []);
    assert.equal(result.packReferences.length, 6);
    assert.deepEqual(result.invalid, [
        'entry of pack "builder": module "core/base/pack" does not exist',
        'src/cli.ts:7: module "core/builder/platforms/android/hooks" belongs to pack "android", not "builder"',
        'src/cli.ts:8: module "core/builder/missing" does not exist',
        'src/cli.ts:9: unknown pack "unknown"',
        'src/cli.ts:10: pack name and module path must be string literals',
    ]);
});

test('engine parts named by a pack must exist in the engine parts catalog', (t) => {
    const root = fixture(t, { 'src/cli.ts': 'export {};', 'engine-parts.json': JSON.stringify({ parts: { core: {} } }) });
    const result = analyze(root, { packs: { ...packs, backend: { ...packs.backend, engine: ['core'] }, builder: { ...packs.builder, engine: ['core', 'native-android'] } } });
    assert.deepEqual(result.invalid, ['engine of pack "builder": engine-parts.json has no part "native-android"']);
});

test('files outside every pack are reported', (t) => {
    const root = fixture(t, { 'src/cli.ts': 'import "./stray";', 'src/stray.ts': 'export {};' });
    assert.deepEqual(analyze(root, { packs }).unmapped, ['src/stray.ts']);
});

test('the baseline only shrinks', () => {
    const baseline = { 'a -> b': ['src/a.ts -> src/b.ts', 'src/a.ts -> src/c.ts'] };
    assert.deepEqual(compareWithBaseline({ 'a -> b': ['src/a.ts -> src/b.ts'], 'c -> a': ['src/c.ts -> src/a.ts'] }, baseline), {
        added: ['c -> a: src/c.ts -> src/a.ts'],
        resolved: ['a -> b: src/a.ts -> src/c.ts'],
    });
});

test('the repository matches its baseline', () => {
    const output = execFileSync(process.execPath, [path.resolve(__dirname, '../check-pack-boundaries.cjs')], { encoding: 'utf8' });
    assert.match(output, /Pack boundaries passed/);
});
