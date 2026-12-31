const assert = require('node:assert/strict');

module.exports = async function checkNpmCompression(t, build) {
    const original = process.env.COCOS_NPM_PACK_CONCURRENCY;
    t.after(() => {
        if (original === undefined) delete process.env.COCOS_NPM_PACK_CONCURRENCY;
        else process.env.COCOS_NPM_PACK_CONCURRENCY = original;
    });
    const fsp = require('node:fs/promises');
    const rename = fsp.rename;
    let active = 0, peak = 0;
    t.mock.method(fsp, 'rename', async (from, to) => {
        await rename(from, to);
        if (to.endsWith('.tgz')) active--;
    });
    async function pack(limit) {
        peak = 0;
        process.env.COCOS_NPM_PACK_CONCURRENCY = String(limit);
        const items = await build(limit, () => { peak = Math.max(peak, ++active); });
        assert.equal(active, 0);
        assert.equal(peak, limit);
        assert.equal(items.length, 3);
        return items.map(item => [item.name, item.sha256, item.bytes]);
    }
    await assert.rejects(pack(0), /COCOS_NPM_PACK_CONCURRENCY/);
    assert.deepEqual(await pack(2), await pack(1));
};
