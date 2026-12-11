const fs = require('node:fs');
const path = require('node:path');

function flatten(value, prefix, result = {}) {
    for (const [key, child] of Object.entries(value)) {
        if (typeof child === 'string') result[`${prefix}.${key}`] = child;
        else if (child && typeof child === 'object') flatten(child, `${prefix}.${key}`, result);
    }
    return result;
}

function buildNls(root) {
    const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    for (const [language, file] of [['en', 'package.nls.json'], ['zh', 'package.nls.zh.json']]) {
        const source = require.resolve(path.join(root, 'i18n', `${language}.js`));
        delete require.cache[source];
        const bundle = flatten(require(source), manifest.name);
        fs.writeFileSync(path.join(root, file), `${JSON.stringify(bundle, null, 4)}\n`, 'utf8');
    }
    console.log(`[build-platform-nls] ${manifest.name}`);
}

const base = path.join(__dirname, '../src/core/builder/platforms');
const platforms = fs.readdirSync(base).sort().filter(name => fs.existsSync(path.join(base, name, 'package.json')));
const selected = process.argv.slice(2);
for (const name of selected) {
    if (!platforms.includes(name)) throw new Error('Unknown built-in platform: ' + name);
}
for (const name of selected.length ? selected : platforms) {
    buildNls(path.join(base, name));
}
