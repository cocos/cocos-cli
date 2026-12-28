'use strict';

const { expect } = require('chai');
const fs = require('fs-extra');
const path = require('path');
const os = require('os');
const { AssetDB } = require('../dist/libs/asset-db');

describe('Metadata created after async stat prefetch', () => {
    const settings = ['COCOS_PERF_ASSET_DB_ASYNC_STAT', 'COCOS_PERF_META_IO_OVERLAP'];
    let root, target, db, saved;

    beforeEach(() => {
        saved = settings.map(key => process.env[key]);
        process.env.COCOS_PERF_ASSET_DB_ASYNC_STAT = '1';
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'assetdb-stat-'));
        target = path.join(root, 'assets');
        fs.ensureDirSync(target);
        const library = path.join(root, 'library');
        fs.ensureDirSync(library);
        db = new AssetDB({ name: 'created', target, library, temp: path.join(root, 'temp'), level: 0 });
    });

    afterEach(async () => {
        try {
            await db.stop();
        } finally {
            fs.removeSync(root);
            settings.forEach((key, i) => {
                if (saved[i] === undefined) delete process.env[key];
                else process.env[key] = saved[i];
            });
        }
    });

    for (const overlap of ['0', '1']) {
        it('indexes a new file once and records its generated meta mtime, overlap ' + overlap, async () => {
            process.env.COCOS_PERF_META_IO_OVERLAP = overlap;
            await db.start();
            const file = path.join(target, 'fresh.json');
            fs.outputJSONSync(file, { value: 1 });
            await db.refresh(file);
            const meta = file + '.meta';
            const { uuid } = fs.readJsonSync(meta);
            expect(db.path2asset.get(file).uuid).to.equal(uuid);
            expect(db.uuid2asset.get(uuid)).to.equal(db.path2asset.get(file));
            expect(db.infoManager.compare(meta, fs.statSync(meta).mtimeMs)).to.equal(true);
            await db.refresh(file);
            expect(db.path2asset.size).to.equal(1);
            expect(fs.readJsonSync(meta).uuid).to.equal(uuid);
        });
    }
});
