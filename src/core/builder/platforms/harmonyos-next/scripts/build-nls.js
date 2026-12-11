const path = require('node:path');
const { buildNls } = require('../../native-common/build-nls');
buildNls(path.join(__dirname, '..'));
