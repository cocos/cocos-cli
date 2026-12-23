'use strict';

const gl = require('gl')(300, 150, { preserveDrawingBuffer: true });
if (!gl) {
    throw new Error('[shader-type-check-child] failed to create WebGL context');
}
const supportedExtensions = gl.getSupportedExtensions() || [];
for (let i = 0; i < supportedExtensions.length; ++i) {
    gl.getExtension(supportedExtensions[i]);
}

const { runStockTypeCheck } = require('./shader-type-check-common');

process.on('message', (m) => {
    if (!m || m.cmd === 'exit') {
        process.exit(0);
    }
    try {
        const res = runStockTypeCheck(gl, m.vertFull, m.fragFull);
        process.send({ id: m.id, ok: res.ok, msg: res.msg || '', shaderRole: res.shaderRole || 'link', workerOk: true });
    } catch (err) {
        process.send({
            id: m.id,
            ok: false,
            msg: String((err && err.stack) || err),
            shaderRole: 'exception',
            workerOk: false,
        });
    }
});

process.on('disconnect', () => {
    process.exit(0);
});
