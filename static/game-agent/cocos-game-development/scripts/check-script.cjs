'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');

const usage = 'node check-script.cjs <cocos-cli-root> <file.ts> [file.ts ...]';

function firstLine(error) {
    return error.message.split(/\r?\n/, 1)[0].slice(0, 360);
}

function check(args) {
    if (args.length === 1 && args[0] === '--help') {
        console.log(usage);
        return 0;
    }
    if (args.length < 2) {
        console.error(usage);
        return 2;
    }

    const [cli, ...files] = args;
    const root = path.resolve(cli);
    let babel, preset;
    try {
        const manifest = path.join(root, 'package.json');
        if (!fs.statSync(path.join(root, 'dist/cli.js')).isFile() || !fs.statSync(manifest).isFile()) {
            throw new Error('expected cocos-cli package.json and dist/cli.js');
        }
        // Resolve Babel and the Cocos TS/decorator preset from the SDK's own transformer.
        const modLo = path.join(root, 'node_modules/@cocos/creator-programming-mod-lo');
        const transformerRequire = createRequire(createRequire(manifest).resolve(modLo));
        babel = transformerRequire('@babel/core');
        preset = transformerRequire.resolve('@cocos/creator-programming-babel-preset-cc');
    } catch (error) {
        console.error('SDK_UNAVAILABLE', firstLine(error));
        return 2;
    }

    for (const file of files) {
        if (!file.endsWith('.ts') || file.endsWith('.d.ts')) {
            console.error('INPUT_ERROR', file, 'expected an authored .ts script');
            return 2;
        }
        const filename = path.resolve(file);
        let source;
        try {
            source = fs.readFileSync(filename, 'utf8');
        } catch (error) {
            console.error('INPUT_ERROR', firstLine(error));
            return 2;
        }
        try {
            babel.parseSync(source, { filename, sourceType: 'module', configFile: false, babelrc: false, presets: [preset] });
        } catch (error) {
            if (error.code === 'BABEL_PARSE_ERROR' && error.loc) {
                const message = error.message.split(/\r?\n/, 1)[0];
                // Keep Babel's original (line:column) coordinates, as in the SDK build log.
                const detail = message.startsWith(filename + ': ') ? message.slice(filename.length + 2) : message;
                console.error('TS_SYNTAX', file, detail.slice(0, 280));
                return 1;
            }
            console.error('SDK_UNAVAILABLE', firstLine(error));
            return 2;
        }
    }
    console.log('TS_SYNTAX_OK', files.length);
    return 0;
}

if (require.main === module) process.exitCode = check(process.argv.slice(2));
module.exports = { check };
