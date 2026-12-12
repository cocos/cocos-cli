'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { createRequire } = require('node:module');
const { compileEffect } = require('./check-effect.cjs');

const usage = 'node test-effect-pixels.cjs <cocos-cli-root> <engine-root>';
const fixture = path.resolve(__dirname, '../examples/hit-flash.effect');
const referenceVertex = 'attribute vec3 a_position; void main() { gl_Position = vec4(a_position, 1.0); }';
const referenceFragment = `
    precision highp float;
    uniform vec4 baseColor, hitColor, flashParams;
    void main() {
        gl_FragColor = vec4(mix(baseColor.rgb, hitColor.rgb, clamp(flashParams.x, 0.0, 1.0)), 1.0);
    }`;

function link(gl, vert, frag) {
    const program = gl.createProgram();
    for (const [type, source] of [[gl.VERTEX_SHADER, vert], [gl.FRAGMENT_SHADER, frag]]) {
        const shader = gl.createShader(type);
        gl.shaderSource(shader, source);
        gl.compileShader(shader);
        assert.ok(gl.getShaderParameter(shader, gl.COMPILE_STATUS), gl.getShaderInfoLog(shader));
        gl.attachShader(program, shader);
    }
    gl.linkProgram(program);
    assert.ok(gl.getProgramParameter(program, gl.LINK_STATUS), gl.getProgramInfoLog(program));
    return program;
}

function draw(gl, program, setMatrices) {
    gl.useProgram(program);
    const position = gl.getAttribLocation(program, 'a_position');
    assert.notEqual(position, -1, 'a_position');
    gl.enableVertexAttribArray(position);
    gl.vertexAttribPointer(position, 3, gl.FLOAT, false, 0, 0);
    function uniform(name) {
        const location = gl.getUniformLocation(program, name);
        assert.notEqual(location, null, name);
        return location;
    }
    if (setMatrices) {
        const identity = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
        for (const name of ['cc_matWorld', 'cc_matView', 'cc_matProj']) {
            gl.uniformMatrix4fv(uniform(name), false, identity);
        }
    }
    gl.uniform4f(uniform('baseColor'), 0.2, 0.4, 0.8, 1);
    gl.uniform4f(uniform('hitColor'), 1, 1, 1, 1);
    const intensity = uniform('flashParams');
    function drawSide(x, amount) {
        gl.viewport(x, 0, 4, 4);
        gl.uniform4f(intensity, amount, 0, 0, 0);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        const rgba = new Uint8Array(4);
        gl.readPixels(x + 2, 2, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, rgba);
        return Array.from(rgba);
    }
    return [0, 0.5, 1, 0].map((amount) => ({
        amount,
        hit: drawSide(0, amount),
        neighbor: drawSide(4, 0),
    }));
}

async function run(args) {
    if (args.length === 1 && args[0] === '--help') return console.log(usage);
    if (args.length !== 2) throw new Error(usage);
    const [cli, engine] = args.map((arg) => path.resolve(arg));
    const effect = await compileEffect(cli, engine, fixture);
    const shader = effect.shaders[0];
    // Choose linear output; turn off optional HDR/debug paths in this particular comparison.
    const macros = shader.defines.map(({ name }) => `#define ${name} ${Number(name === 'CC_USE_FLOAT_OUTPUT')}`);
    const prefix = ['#version 100', ...macros, ''].join('\n');
    const gl = createRequire(path.join(cli, 'package.json'))('gl')(8, 4, { preserveDrawingBuffer: true });
    assert.ok(gl, 'headless GL context');
    try {
        gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
        gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 0, 3, -1, 0, -1, 3, 0]), gl.STATIC_DRAW);
        const expected = draw(gl, link(gl, referenceVertex, referenceFragment), false);
        const actual = draw(gl, link(gl, prefix + shader.glsl1.vert, prefix + shader.glsl1.frag), true);
        assert.deepEqual(actual, expected, 'Effect and reference GLSL differ');
        const base = [51, 102, 204, 255];
        assert.deepEqual(actual[0].hit, base);
        assert.deepEqual(actual[2].hit, [255, 255, 255, 255]);
        assert.deepEqual(actual[3].hit, base);
        for (const sample of actual) assert.deepEqual(sample.neighbor, base);
        assert.equal(gl.getError(), gl.NO_ERROR);
        console.log(JSON.stringify({ result: 'PASS', samples: actual }, null, 2));
    } finally {
        gl.getExtension('STACKGL_destroy_context')?.destroy();
    }
}

run(process.argv.slice(2)).catch((error) => {
    console.error(error.message || String(error));
    process.exitCode = 1;
});
