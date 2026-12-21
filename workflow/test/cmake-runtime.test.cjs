'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Run after setup:dev on the native CI matrix. Use the simulator generators
// and an absolute path so a system installation cannot hide a broken bundle.
test('bundled CMake can configure, build, install and run a native project', {
    skip: !['win32', 'darwin'].includes(process.platform),
}, t => {
    const windows = process.platform === 'win32';
    const root = path.resolve(__dirname, '../../static/tools/cmake');
    if (!process.env.CI && !fs.existsSync(root)) return t.skip('Run npm run download-tools to install CMake');
    const bin = path.join(root, 'bin');
    const cmake = path.join(bin, windows ? 'cmake.exe' : 'cmake');
    assert.deepEqual(fs.readdirSync(bin).sort(), windows ? ['cmake.exe', 'cmcldeps.exe'] : ['cmake']);
    for (const dir of ['doc', 'man', 'Frameworks', 'MacOS', 'PlugIns', 'Resources']) {
        assert.ok(!fs.existsSync(path.join(root, dir)), dir);
    }
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'cli cmake '));
    t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
    fs.writeFileSync(path.join(cwd, 'CMakeLists.txt'), [
        'cmake_minimum_required(VERSION 3.20)',
        'project(smoke LANGUAGES C CXX)',
        'add_executable(smoke main.cpp)',
        'install(TARGETS smoke DESTINATION bin)',
    ].join('\n'));
    fs.writeFileSync(path.join(cwd, 'main.cpp'), 'int main() { return 0; }\n');
    const run = (...args) => execFileSync(cmake, args, { cwd, stdio: 'inherit' });
    run('-S', '.', '-B', 'build', '-G', ...(windows ? ['Visual Studio 17 2022', '-A', 'x64'] : ['Xcode']));
    run('--build', 'build', '--config', 'Release');
    run('--install', 'build', '--config', 'Release', '--prefix', path.join(cwd, 'out'));
    execFileSync(path.join(cwd, 'out/bin', windows ? 'smoke.exe' : 'smoke'));
});
