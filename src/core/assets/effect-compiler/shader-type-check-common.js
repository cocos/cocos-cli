'use strict';

const getDefineString = (defines) =>
    defines.reduce((acc, cur) => {
        let value = 1; // enable all boolean swithces
        switch (cur.type) {
            case 'string':
                value = cur.options[0];
                break;
            case 'number':
                value = cur.range[0];
                break;
            case 'constant':
                value = cur.default;
                break;
            case 'boolean':
                value = cur.default === undefined ? 1 : cur.default;
                break;
        }
        return `${acc}#define ${cur.name} ${value}\n`;
    }, '');

const formatCompileErrorMsg = (err, source) => {
    let lineNumber = 1;
    const dump = source.replace(/^|\n/g, () => `\n${lineNumber++} `);
    return `EFX2406: compilation failed: ↓↓↓↓↓ EXPAND THIS MESSAGE FOR MORE INFO ↓↓↓↓↓\n${err}\n${dump}`;
};

function runStockTypeCheck(gl, vertFull, fragFull) {
    const vs = gl.createShader(gl.VERTEX_SHADER);
    gl.shaderSource(vs, vertFull);
    gl.compileShader(vs);
    if (!gl.getShaderParameter(vs, gl.COMPILE_STATUS)) {
        const err = gl.getShaderInfoLog(vs);
        gl.deleteShader(vs);
        return { ok: false, msg: formatCompileErrorMsg(err, vertFull), shaderRole: 'vert' };
    }

    const fs = gl.createShader(gl.FRAGMENT_SHADER);
    gl.shaderSource(fs, fragFull);
    gl.compileShader(fs);
    if (!gl.getShaderParameter(fs, gl.COMPILE_STATUS)) {
        const err = gl.getShaderInfoLog(fs);
        gl.deleteShader(vs);
        gl.deleteShader(fs);
        return { ok: false, msg: formatCompileErrorMsg(err, fragFull), shaderRole: 'frag' };
    }

    const prog = gl.createProgram();
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    const ok = !!gl.getProgramParameter(prog, gl.LINK_STATUS);
    let err = null;
    if (!ok) {
        err = gl.getProgramInfoLog(prog);
        gl.deleteProgram(prog);
        gl.deleteShader(fs);
        gl.deleteShader(vs);
        return { ok: false, msg: `EFX2407: link failed: ${err}`, shaderRole: 'link' };
    }
    gl.deleteProgram(prog);
    gl.deleteShader(fs);
    gl.deleteShader(vs);
    return { ok: true, msg: '', shaderRole: 'link' };
}

module.exports = { getDefineString, formatCompileErrorMsg, runStockTypeCheck };
