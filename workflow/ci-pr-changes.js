#!/usr/bin/env node
const fs = require('node:fs');

function normalize(file) {
    return String(file ?? '').replace(/\\/g, '/').replace(/^\.\//, '');
}

function isDtsFile(file) {
    const name = normalize(file);
    return name === '.github/workflows/check-dts.yml'
        || name === '.github/workflows/publish-dts.yml'
        || name === 'packages/cocos-cli-types'
        || name.startsWith('packages/cocos-cli-types/');
}

function isDocsFile(file) {
    const name = normalize(file);
    if (!name || name.startsWith('static/') || name.startsWith('packages/engine/')) return false;
    if (name === 'LICENSE' || name === 'CONTRIBUTING.md' || name === 'readme.md' || name === 'README-zh.md') return true;
    if (name === 'docs' || name.startsWith('docs/')) return true;
    return name.endsWith('.md');
}

function classify(files) {
    const changed = [...new Set(files.map(file => normalize(file).trim()).filter(Boolean))];
    if (changed.length === 0) {
        return { prTest: true, checkDts: true, reason: 'No changed files listed, running PR checks.' };
    }
    if (changed.every(isDtsFile)) {
        return { prTest: false, checkDts: true, reason: 'Only dts-related files changed, skipping pr-test.' };
    }
    if (changed.every(isDocsFile)) {
        return { prTest: false, checkDts: false, reason: 'Only documentation files changed, skipping pr-test and check-dts.' };
    }
    return { prTest: true, checkDts: true, reason: 'Runtime or mixed files changed, running PR checks.' };
}

function parseCli(argv) {
    let job = 'pr-test';
    const files = [];
    for (let index = 0; index < argv.length; index++) {
        if (argv[index] === '--job') {
            job = argv[++index];
            continue;
        }
        files.push(argv[index]);
    }
    return { job, files };
}

if (require.main === module) {
    try {
        const { job, files } = parseCli(process.argv.slice(2));
        const changed = files.length ? files : fs.readFileSync(0, 'utf8').split(/\r?\n/);
        const result = classify(changed);
        console.log(result.reason);
        if (process.env.GITHUB_OUTPUT) {
            const shouldRun = job === 'check-dts' ? result.checkDts : result.prTest;
            fs.appendFileSync(process.env.GITHUB_OUTPUT, `should_run=${shouldRun}\n`);
        } else {
            process.stdout.write(`${JSON.stringify(result)}\n`);
        }
    } catch (error) {
        console.error(error.message);
        process.exitCode = 1;
    }
}

module.exports = { classify, isDocsFile, isDtsFile };
