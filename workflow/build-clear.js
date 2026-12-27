const fse = require('fs-extra');
const path = require('path');
(async () => {
    if (process.env.COCOS_KEEP_DIST === 'true') return;
    await fse.emptyDir(path.join(__dirname, '..', 'dist'));
})();
