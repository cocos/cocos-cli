'use strict';

const { existsSync } = require('node:fs');
const { join } = require('node:path');

// The builder and the project component both need this lookup before a build.
// Keep it independent of the platform registry and the active project singleton.
/**
 * @param {string} root
 * @param {string} platform
 * @param {string} taskName
 * @param {string} [dirname]
 */
function buildTemplateDirs(root, platform, taskName, dirname) {
    return [taskName, dirname || platform, 'common'].map(name => join(root, name)).filter(dir => existsSync(dir));
}

/**
 * @param {string[]} directories In order of precedence.
 * @param {string} relativeUrl
 */
function findTemplateFile(directories, relativeUrl) {
    for (const dir of directories) {
        const file = join(dir, relativeUrl);
        if (existsSync(file)) return file;
    }
    return '';
}

module.exports = { buildTemplateDirs, findTemplateFile };
