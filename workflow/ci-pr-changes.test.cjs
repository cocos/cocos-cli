const { test } = require('node:test');
const assert = require('node:assert/strict');
const { classify } = require('./ci-pr-changes');

test('dts-only changes skip PR Test and still run Check DTS', () => {
    const result = classify([
        'packages/cocos-cli-types/index.d.ts',
        '.github/workflows/check-dts.yml',
    ]);
    assert.equal(result.prTest, false);
    assert.equal(result.checkDts, true);
});

test('documentation-only changes skip PR Test and Check DTS', () => {
    const result = classify(['docs/en/quick-start.md', 'readme.md', 'LICENSE']);
    assert.equal(result.prTest, false);
    assert.equal(result.checkDts, false);
});

test('runtime docs and mixed changes still run both PR checks', () => {
    assert.deepEqual(
        { prTest: classify(['static/game-agent/cocos-game-development/SKILL.md']).prTest, checkDts: classify(['static/game-agent/cocos-game-development/SKILL.md']).checkDts },
        { prTest: true, checkDts: true },
    );
    const mixed = classify(['docs/en/quick-start.md', 'src/core/scene/index.ts']);
    assert.equal(mixed.prTest, true);
    assert.equal(mixed.checkDts, true);
});

test('an empty change list still runs both PR checks', () => {
    const result = classify(['', '  ']);
    assert.equal(result.prTest, true);
    assert.equal(result.checkDts, true);
});
