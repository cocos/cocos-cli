/**
 * Portable (`any`) component/part archives are published only from macOS.
 * Windows and Linux dailybuilds only add host-specific archives into the same registry index.
 * Tests and one-off packs can pass `{ publishAny: true }` or `--publish-any` to override.
 */
'use strict';

const PORTABLE_PUBLISHER = 'darwin';

function publishesPortable(options = {}, platform = process.platform) {
    if (options.publishAny === true) return true;
    if (options.publishAny === false) return false;
    return platform === PORTABLE_PUBLISHER;
}

module.exports = { PORTABLE_PUBLISHER, publishesPortable };
