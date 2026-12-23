'use strict';

const { parentPort, workerData } = require('worker_threads');
const pixelsMod = require(workerData.pixelsModulePath);

parentPort.on('message', (msg) => {
    try {
        const faceData = new Uint8Array(msg.faceSize * msg.faceSize * 4);
        const facePixels = { width: msg.faceSize, height: msg.faceSize, data: faceData };
        const inPixels = { width: msg.inWidth, height: msg.inHeight, data: msg.inData };
        pixelsMod.transformSingleFace(inPixels, msg.faceIdx, facePixels, msg.opts, msg.usePowLut);
        parentPort.postMessage({ jobId: msg.jobId, faceIdx: msg.faceIdx, buffer: faceData.buffer }, [faceData.buffer]);
    } catch (err) {
        const stack = (err && err.stack) || String(err);
        parentPort.postMessage({ jobId: msg.jobId, faceIdx: msg.faceIdx, error: stack });
    }
});
