const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const path = require('node:path');
const { test } = require('node:test');

const normalizer = path.join(__dirname, '../normalize-dts-api-lines.cjs');

function removedLines(before, after) {
    const normalize = lines => new Set(execFileSync(process.execPath, [normalizer], {
        input: lines.join('\r\n'),
        encoding: 'utf8',
    }).split('\n'));
    const added = normalize(after);
    return [...normalize(before)].filter(line => !added.has(line));
}

test('adding or reordering generated i18n keys does not remove existing API', () => {
    const before = "declare type I18nKeys = 'assets.title' | 'builder.title';";
    const after = "declare type I18nKeys = 'builder.title' | 'assets.title' | 'builder.options.taskName';";

    // The alias is emitted in both base.d.ts and scene.d.ts snapshots.
    assert.deepEqual(removedLines([before, before], [after, after]), []);
});

test('removing a key is detected even if a key with different casing is added', () => {
    assert.deepEqual(removedLines(
        ["declare type I18nKeys = 'common.Object' | 'builder.title';"],
        ["declare type I18nKeys = 'common.object' | 'builder.title';"],
    ), ["declare type I18nKeys = 'common.Object';"]);
});

test('an unrelated API declaration removal is still detected', () => {
    const signature = 'export declare function init(projectPath: string): Promise<void>;';
    assert.deepEqual(removedLines(
        ["declare type I18nKeys = 'assets.title';", signature],
        ["declare type I18nKeys = 'assets.title' | 'builder.title';"],
    ), [signature]);
});
