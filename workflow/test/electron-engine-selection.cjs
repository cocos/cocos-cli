/* eslint-disable @typescript-eslint/no-require-imports */
/* global require, process */
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const [cli, engine, version, revision] = process.argv.slice(2);
assert(!fs.existsSync(path.join(cli, 'packages/engine')), 'Electron release unexpectedly embeds an Engine SDK');
const { selectEnginePath } = require(path.join(cli, 'dist/core/engine/selection.js'));
const { checkEngineCompatibility } = require(path.join(cli, 'workflow/engine-compatibility.js'));
const selected = selectEnginePath(engine);
assert.equal(fs.realpathSync(selected.path), fs.realpathSync(engine));
assert.equal(selected.version, version);
assert.equal(selected.revision, revision);
checkEngineCompatibility(selected, cli, 'web');
