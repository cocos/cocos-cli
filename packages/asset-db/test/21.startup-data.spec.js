'use strict';

const { expect } = require('chai');
const fs = require('fs-extra');
const path = require('node:path');
const os = require('node:os');
const { AssetDB } = require('../dist/libs/asset-db');
const { AssetActionEnum } = require('../dist/libs/asset');
const { Importer } = require('../dist/libs/importer');
const { DataManager } = require('../dist/libs/data');
const { setDistributedImportExecHandler } = require('../dist/libs/task');

describe('Startup data persistence after the initial debounce', () => {
    let root, db, file, imported;
    class TestImporter extends Importer {
        get name() { return 'slow-material'; }
        get versionCode() { return 7; }
    }
    beforeEach(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'assetdb-startup-'));
        const target = path.join(root, 'assets');
        const library = path.join(root, 'library');
        fs.ensureDirSync(library);
        fs.outputFileSync(path.join(target, 'fixture.slow'), 'material');
        db = new AssetDB({ name: 'slow', target, library, temp: path.join(root, 'temp'), level: 0 });
        db.importerManager.add(TestImporter, ['.slow']);
        file = path.join(library, '.slow-data.json');
        setDistributedImportExecHandler(async (database, asset, importer) => {
            if (importer.name !== 'slow-material') return undefined;
            // Force the same ordering as a job that completes after the 400 ms save.
            database.dataManager.saveImmediate();
            imported = asset.uuid;
            asset.versionCode = importer.versionCode;
            asset.meta.ver = importer.version;
            asset.imported = true;
            asset.action = AssetActionEnum.none;
            // The parent installs the returned tree by replacing the row.
            database.dataManager.dataMap[asset.uuid] = {
                url: asset.url, versionCode: asset.versionCode, value: { depends: ['shader-id'] },
            };
            return true;
        });
    });
    afterEach(async () => {
        setDistributedImportExecHandler(null);
        await db.stop();
        fs.removeSync(root);
    });
    it('exposes the completed versions and dependencies on disk before start resolves', async () => {
        await db.start();
        expect(imported).to.be.a('string');
        const fresh = new DataManager(console);
        await fresh.setRecordJSON(file);
        expect(fresh.dataMap[imported]).to.deep.equal(db.dataManager.dataMap[imported]);
        expect(fresh.dataMap[imported].versionCode).to.equal(7);
        expect(fresh.dataMap[imported].value.depends).to.deep.equal(['shader-id']);
    });
    it('preserves a late local version update after the placeholder is saved', async () => {
        const manager = new DataManager(console);
        await manager.setRecordJSON(file);
        const asset = { uuid: 'local', url: 'db://slow/a', versionCode: 0 };
        manager.empty(asset);
        manager.saveImmediate();
        asset.versionCode = 9;
        manager.update(asset);
        await new Promise(resolve => setTimeout(resolve, 500));
        expect(fs.readJsonSync(file).local.versionCode).to.equal(9);
    });
});
