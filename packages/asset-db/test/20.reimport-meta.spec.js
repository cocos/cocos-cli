'use strict';

const { expect } = require('chai');
const fs = require('fs-extra');
const os = require('os');
const path = require('path');
const { MetaManager } = require('../dist/libs/meta');

describe('Reimport metadata during a worker write', () => {
    let root, file, manager, warnings;
    beforeEach(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'assetdb-meta-'));
        file = path.join(root, 'unlit-sky.effect.meta');
        warnings = [];
        manager = new MetaManager({ debug() {}, warn: value => warnings.push(value) });
    });
    afterEach(() => fs.removeSync(root));

    for (const partial of ['', '{"uuid":']) {
        it('re-reads a truncated file without installing partial state ' + partial.length, async () => {
            fs.writeFileSync(file, partial);
            const reading = manager.readForReimport(file);
            expect(manager.path2meta[file]).to.equal(undefined);
            fs.writeJsonSync(file, { uuid: 'fixture', importer: 'effect', subMetas: {}, userData: {}, files: [] });
            expect(await reading).to.equal(true);
            expect(manager.path2meta[file].json.uuid).to.equal('fixture');
            expect(warnings).to.have.length(0);
        });
    }

    it('reports persistent corruption and leaves the file untouched', async () => {
        fs.writeFileSync(file, '{"uuid":');
        expect(await manager.readForReimport(file)).not.to.equal(true);
        expect(warnings.some(w => w instanceof SyntaxError)).to.equal(true);
        expect(fs.readFileSync(file, 'utf8')).to.equal('{"uuid":');
    });

    it('preserves missing-file behavior', async () => {
        expect(await manager.readForReimport(file)).to.equal(false);
    });
});
