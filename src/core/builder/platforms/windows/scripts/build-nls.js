const path = require('node:path');
const { buildNls } = require('../../../../../../workflow/build-platform-nls');
buildNls(path.join(__dirname, '..'));
