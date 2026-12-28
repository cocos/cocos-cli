#!/usr/bin/env node
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const generated = path.join(root, 'e2e/types/mcp-tools.generated.ts');
const stampFile = path.join(root, 'e2e/types/mcp-tools.generated.stamp');

function stampDist(base = root) {
    const dist = path.join(base, 'dist');
    const hash = crypto.createHash('sha256');
    const walk = (directory) => {
        if (!fs.existsSync(directory)) return;
        for (const name of fs.readdirSync(directory).sort()) {
            const target = path.join(directory, name);
            const stat = fs.statSync(target);
            if (stat.isDirectory()) walk(target);
            else {
                hash.update(`${path.relative(dist, target).split(path.sep).join('/')}:${stat.size}:`);
                hash.update(fs.readFileSync(target));
                hash.update('\n');
            }
        }
    };
    walk(dist);
    return hash.digest('hex');
}

function mcpTypesReady(base = root) {
    const output = path.join(base, 'e2e/types/mcp-tools.generated.ts');
    const stamp = path.join(base, 'e2e/types/mcp-tools.generated.stamp');
    if (!fs.existsSync(output) || fs.statSync(output).size === 0 || !fs.existsSync(stamp)) return false;
    return fs.readFileSync(stamp, 'utf8').trim() === stampDist(base);
}

function writeMcpTypesStamp(base = root) {
    fs.mkdirSync(path.join(base, 'e2e/types'), { recursive: true });
    fs.writeFileSync(path.join(base, 'e2e/types/mcp-tools.generated.stamp'), `${stampDist(base)}\n`);
}

if (require.main === module) {
    if (process.argv.includes('--write')) writeMcpTypesStamp();
    else if (!mcpTypesReady()) {
        console.error('Generated MCP types are missing or stale.');
        process.exitCode = 1;
    }
}

module.exports = { mcpTypesReady, writeMcpTypesStamp, stampDist, generated, stampFile };
