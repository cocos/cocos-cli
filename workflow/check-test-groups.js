#!/usr/bin/env node
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const path = require('node:path');
const parallelFiles = require('./parallel-tests.json');

const root = path.resolve(__dirname, '..');
function discover(config) {
    return JSON.parse(execFileSync(process.execPath, [
        require.resolve('jest/bin/jest'), '--config', config, '--listTests', '--json',
    ], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
}

const all = discover('jest.config.ts');
const parallel = discover('jest.parallel.config.ts');
const serial = discover('jest.serial.config.ts');
assert.equal(new Set(parallelFiles).size, parallelFiles.length, 'Duplicate allowlist entries');
assert.deepEqual(new Set(parallel), new Set(parallelFiles.map(file => path.resolve(root, file))), 'Stale/undiscoverable allowlist entries');
assert.equal(parallel.filter(file => serial.includes(file)).length, 0, 'Test groups overlap');
assert.deepEqual(new Set([...parallel, ...serial]), new Set(all), 'Test groups must cover the original suite');
const { assignSerialShards, isolated } = require('./serial-shard');
const serialRelative = serial.map(file => path.relative(root, file).split(path.sep).join('/'));
for (const file of isolated) {
    assert.ok(serialRelative.includes(file), `Isolated test is missing from the serial suite: ${file}`);
}
const shards = assignSerialShards(serialRelative.filter(file => !isolated.has(file)), 3);
for (let index = 0; index < shards.length; index++) {
    for (let other = index + 1; other < shards.length; other++) {
        assert.equal(shards[index].files.filter(file => shards[other].files.includes(file)).length, 0, 'Serial shards overlap');
    }
}
assert.deepEqual(new Set(shards.flatMap(shard => shard.files)), new Set(serialRelative.filter(file => !isolated.has(file))), 'Serial shards must cover the serial suite');
console.log(`Test groups verified: ${all.length} total = ${parallel.length} parallel + ${serial.length} serial`);
console.log(`Serial shards verified: ${shards.map(shard => shard.files.length).join('+')} files, ${shards.map(shard => shard.seconds + 's').join('/')} estimated`);
