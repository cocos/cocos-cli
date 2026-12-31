'use strict';

// Keep source timestamps and explicit modes for identical ZIPs on both hosts.
// Keep the module tree intact, including platform files, compiler probes and
// generator templates. Windows Ninja uses cmcldeps for resource compilation.
async function cmakeRuntime(archive) {
    const JSZip = require('jszip');
    const source = await JSZip.loadAsync(archive);
    const runtime = new JSZip();
    source.forEach((name, entry) => {
        if (entry.dir) return;
        if (/^doc\/cmake\/(LICENSE\.rst|CONTRIBUTORS\.rst|cm[^/]+\/(COPYING|NOTICE|LICENSE|Copyright\.txt))$/.test(name)) {
            name = name.replace('doc/cmake/', 'share/cmake-4.4/Licenses/');
        } else if (!/^bin\/(cmake|cmake\.exe|cmcldeps\.exe)$/.test(name)
            && !/^share\/cmake-4\.4\/(Modules|Templates|Licenses)\//.test(name)) {
            return;
        }
        runtime.file(name, entry.async('nodebuffer'), {
            date: entry.date, createFolders: false,
            unixPermissions: name.startsWith('bin/') ? 0o100755 : 0o100644,
        });
    });
    return runtime.generateAsync({ type: 'nodebuffer', platform: 'UNIX', compression: 'DEFLATE' });
}

module.exports = { cmakeRuntime };
