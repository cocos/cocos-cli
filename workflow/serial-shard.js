#!/usr/bin/env node
const { execFileSync } = require('node:child_process');
const path = require('node:path');
const durations = require('./serial-durations.json');
const isolated = new Set(require('./ci-isolated-tests.json'));

const root = path.resolve(__dirname, '..');
const DEFAULT_SECONDS = 2;

function parseShard(value) {
    const match = /^([1-9]\d*)\/([1-9]\d*)$/.exec(value ?? '');
    if (!match || Number(match[1]) > Number(match[2])) {
        throw new Error('Serial shard must look like 1/2.');
    }
    return { index: Number(match[1]), total: Number(match[2]) };
}

function listSerialTests() {
    return JSON.parse(execFileSync(process.execPath, [
        require.resolve('jest/bin/jest'), '--config', 'jest.serial.config.ts', '--listTests', '--json',
    ], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }))
        .map(file => path.relative(root, file).split(path.sep).join('/'))
        .sort();
}

function weight(file) {
    return durations[file] ?? DEFAULT_SECONDS;
}

function assignSerialShards(files, total) {
    const bins = Array.from({ length: total }, () => ({ seconds: 0, files: [] }));
    const ordered = [...files].sort((left, right) => weight(right) - weight(left) || left.localeCompare(right));
    for (const file of ordered) {
        bins.sort((left, right) => left.seconds - right.seconds || left.files.length - right.files.length);
        bins[0].files.push(file);
        bins[0].seconds += weight(file);
    }
    return bins.map(bin => ({
        seconds: bin.seconds,
        files: bin.files.sort(),
    }));
}

function serialShardFiles(shard, files = listSerialTests(), excludeIsolated = false) {
    const { index, total } = parseShard(shard);
    const pool = excludeIsolated ? files.filter(file => !isolated.has(file)) : files;
    return assignSerialShards(pool, total)[index - 1].files;
}

if (require.main === module) {
    try {
        const files = serialShardFiles(process.argv[2]);
        process.stdout.write(files.join('\n') + (files.length ? '\n' : ''));
    } catch (error) {
        console.error(error.message);
        process.exitCode = 1;
    }
}

module.exports = { assignSerialShards, isolated, listSerialTests, parseShard, serialShardFiles, weight };
