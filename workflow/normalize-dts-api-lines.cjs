const { readFileSync } = require('node:fs');

const generatedI18nKeys = /^declare type I18nKeys = ('[^'\\]+'(?: \| '[^'\\]+')*);$/;
const lines = readFileSync(0, 'utf8').split(/\r?\n/);

const normalized = lines.flatMap(line => {
    const union = generatedI18nKeys.exec(line);
    if (union) {
        // Adding a valid key expands the inputs accepted by I18n.t.
        // Keep each key's spelling so removing or renaming it is still detected.
        return Array.from(union[1].matchAll(/'([^'\\]+)'/g), ([, key]) => `declare type I18nKeys = '${key}';`);
    }

    return line.replace(/"/g, "'").replace(/\bObject\b/g, 'object').replace(/,\s*$/, '');
});

process.stdout.write(normalized.join('\n'));
