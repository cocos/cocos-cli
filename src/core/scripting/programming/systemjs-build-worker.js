'use strict';

const { parentPort, workerData } = require('worker_threads');

(async () => {
    try {
        const moduleSystem = require(workerData.moduleSystemPath);
        await moduleSystem.build({
            out: workerData.outFile,
            minify: false,
            sourceMap: true,
            platform: 'web-mobile',
            editor: true,
        });
        if (parentPort) {
            parentPort.postMessage({ ok: true });
        }
    } catch (err) {
        const message = (err && (err.stack || err.message)) || String(err);
        if (parentPort) {
            parentPort.postMessage({ ok: false, error: message });
        } else {
            throw err;
        }
    }
})();
