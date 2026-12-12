'use strict';

const { createHash } = require('node:crypto');
const { readFileSync, realpathSync } = require('node:fs');
const { registerHooks } = require('node:module');
const { pathToFileURL } = require('node:url');

// Freeze the entry point after verifying its bytes. Runtime imports still use the project's normal resolution.
try {
    const client = process.argv[1];
    const expected = process.env.COCOS_PREVIEW_CLIENT_SHA256;
    delete process.env.COCOS_PREVIEW_CLIENT_SHA256;
    if (!client || !/^[a-f0-9]{64}$/.test(expected ?? '') || realpathSync(client) !== client) throw new Error('invalid path');
    const source = readFileSync(client);
    if (createHash('sha256').update(source).digest('hex') !== expected) throw new Error('changed client');
    const entry = pathToFileURL(client).href;
    registerHooks({
        load(url, context, next) {
            if (url !== entry) return next(url, context);
            const format = context.format ?? next(url, context).format;
            return { format, source, shortCircuit: true };
        },
    });
} catch {
    console.log(JSON.stringify({ status: 'UNVERIFIED', exit_code: 2,
        diagnostic: '试玩客户端与接入时的版本不同，请核对后重新登记。' }));
    process.exit(2);
}
