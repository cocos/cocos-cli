/* global window */

window.CC_EDITOR = true;
const serverUrl = window.WebEnv.serverURL;
const stubFixEnabled = window.WebEnv.sceneEditorStubFix !== false;
const unhandledMessagesWarned = new Set();

window.Editor = {
    Message: {
        request: async function (target, method, uuid) {
            if (method === 'query-asset-info') {
                return await fetch(`${serverUrl}/query-asset-info/${encodeURIComponent(uuid)}`)
                    .then(function (r) {
                        if (!r.ok) {
                            console.warn('[editor-stub-preload] query-asset-info failed:', uuid, r.status);
                            return null;
                        }
                        return r.json();
                    })
                    .catch(function (err) {
                        console.warn('[editor-stub-preload] query-asset-info error:', uuid, err);
                        return null;
                    });
            } else if (method === 'query-engine-info') {
                return await fetch(`${serverUrl}/engine/query-engine-info`)
                    .then(function (r) { return r.ok ? r.json() : null; })
                    .catch(function (err) {
                        console.warn('[editor-stub-preload] query-engine-info error:', err);
                        return null;
                    });
            } else if (stubFixEnabled && method === 'query-path') {
                return await fetch(`${serverUrl}/engine/query-path?target=${encodeURIComponent(uuid)}`)
                    .then(function (r) {
                        if (!r.ok) {
                            console.warn('[editor-stub-preload] query-path failed:', uuid, r.status);
                            return null;
                        }
                        return r.json().then(function (data) { return data && data.path ? data.path : null; });
                    })
                    .catch(function (err) {
                        console.warn('[editor-stub-preload] query-path error:', uuid, err);
                        return null;
                    });
            }
            const key = target + '.' + method;
            if (stubFixEnabled && !unhandledMessagesWarned.has(key)) {
                unhandledMessagesWarned.add(key);
                console.warn('[editor-stub-preload] unhandled Editor.Message.request:', key);
            }
            return Promise.resolve(null);
        },
    },
    Selection: {
        getSelected: function (_type) { return []; },
        getLastSelected: function (_type) { return ''; },
        select: function (_type, _uuid) {},
        unselect: function (_type, _uuid) {},
        clear: function (_type) {},
    },
    Profile: {
        load: function () { return Promise.resolve({}); },
        getConfig: function () { return undefined; },
        setConfig: function () {},
    },
    Panel: {
        open: function () {},
        close: function () {},
    },
    Utils: {
        refreshSelectedInspector: function () {},
    },
    Clipboard: {
        read: function () { return ''; },
        write: function () {},
    },
};

if (stubFixEnabled) {
    window.Editor.Project = {
        path: window.WebEnv.projectPath || '',
    };
}

if (typeof window.require === 'undefined') {
    const fsMock = {
        readFile: function (filePath) {
            const requestUrl = `${serverUrl}/engine/read-file-sync?path=${encodeURIComponent(filePath)}`;
            return fetch(requestUrl).then(function (res) {
                if (res.ok) {
                    return res.arrayBuffer();
                }
                throw new Error('Failed to read file: ' + filePath);
            });
        },
        readFileSync: function (filePath, options) {
            const requestUrl = `${serverUrl}/engine/read-file-sync?path=${encodeURIComponent(filePath)}`;
            const xhr = new XMLHttpRequest();
            xhr.open('GET', requestUrl, false); // synchronous
            xhr.overrideMimeType('text/plain; charset=x-user-defined');
            xhr.send(null);

            if (xhr.status === 200) {
                const val = xhr.responseText;
                const len = val.length;
                const buf = new Uint8Array(len);
                for (let i = 0; i < len; i++) {
                    buf[i] = val.charCodeAt(i) & 0xff;
                }
                if (stubFixEnabled) {
                    const encoding = typeof options === 'string' ? options : (options && options.encoding);
                    if (encoding) {
                        return new TextDecoder(encoding).decode(buf);
                    }
                }
                return buf;
            }
            throw new Error('Failed to read file synchronously: ' + filePath);
        }
    };

    const pathMock = (function () {
        function normalizeString(p) {
            const isAbs = p.startsWith('/');
            const trailingSlash = p.length > 0 && p.endsWith('/');
            const parts = p.split('/');
            const out = [];
            for (const part of parts) {
                if (!part || part === '.') continue;
                if (part === '..') {
                    if (out.length && out[out.length - 1] !== '..') {
                        out.pop();
                    } else if (!isAbs) {
                        out.push('..');
                    }
                } else {
                    out.push(part);
                }
            }
            let res = out.join('/');
            if (isAbs) res = '/' + res;
            if (!res) res = isAbs ? '/' : '.';
            if (trailingSlash && !res.endsWith('/')) res += '/';
            return res;
        }
        const pathApi = {
            sep: '/',
            delimiter: ':',
            normalize: function (p) { return normalizeString(String(p || '')); },
            isAbsolute: function (p) { return String(p).startsWith('/'); },
            join: function () {
                const args = Array.prototype.slice.call(arguments).filter(function (s) { return s !== undefined && s !== null && s !== ''; });
                if (!args.length) return '.';
                return normalizeString(args.join('/'));
            },
            resolve: function () {
                const args = Array.prototype.slice.call(arguments);
                let resolved = '';
                for (let i = args.length - 1; i >= -1; i--) {
                    const seg = i >= 0 ? args[i] : '/';
                    if (!seg) continue;
                    resolved = resolved ? seg + '/' + resolved : seg;
                    if (seg.startsWith('/')) break;
                }
                return normalizeString('/' + resolved).replace(/\/+$/, '') || '/';
            },
            dirname: function (p) {
                const s = String(p).replace(/\/+$/, '');
                const idx = s.lastIndexOf('/');
                if (idx < 0) return '.';
                if (idx === 0) return '/';
                return s.slice(0, idx);
            },
            basename: function (p, ext) {
                const s = String(p).replace(/\/+$/, '');
                let base = s.slice(s.lastIndexOf('/') + 1);
                if (ext && base.endsWith(ext) && base !== ext) base = base.slice(0, base.length - ext.length);
                return base;
            },
            extname: function (p) {
                const base = pathApi.basename(p);
                const idx = base.lastIndexOf('.');
                if (idx <= 0) return '';
                return base.slice(idx);
            },
            relative: function (from, to) {
                const a = pathApi.resolve(from).split('/').filter(Boolean);
                const b = pathApi.resolve(to).split('/').filter(Boolean);
                let i = 0;
                while (i < a.length && i < b.length && a[i] === b[i]) i++;
                const up = new Array(a.length - i).fill('..');
                return up.concat(b.slice(i)).join('/');
            },
            parse: function (p) {
                const dir = pathApi.dirname(p);
                const base = pathApi.basename(p);
                const ext = pathApi.extname(p);
                const root = pathApi.isAbsolute(p) ? '/' : '';
                return { root: root, dir: dir, base: base, ext: ext, name: ext ? base.slice(0, -ext.length) : base };
            },
            format: function (obj) {
                const dir = obj.dir || obj.root || '';
                const base = obj.base || ((obj.name || '') + (obj.ext || ''));
                if (!dir) return base;
                return dir.endsWith('/') ? dir + base : dir + '/' + base;
            },
        };
        pathApi.posix = pathApi;
        pathApi.win32 = pathApi;
        return pathApi;
    })();

    const globbySyncFn = function (pattern) {
        try {
            const xhr = new XMLHttpRequest();
            xhr.open('GET', `${serverUrl}/engine/glob-sync?pattern=${encodeURIComponent(pattern)}`, false);
            xhr.send(null);
            if (xhr.status === 200) {
                return JSON.parse(xhr.responseText) || [];
            }
            console.warn('[editor-stub-preload] globby.sync failed:', pattern, xhr.status);
            return [];
        } catch (err) {
            console.warn('[editor-stub-preload] globby.sync error:', pattern, err);
            return [];
        }
    };
    const globbyMock = function (pattern) {
        return Promise.resolve(globbySyncFn(pattern));
    };
    globbyMock.sync = globbySyncFn;
    globbyMock.globbySync = globbySyncFn;
    globbyMock.globby = globbyMock;

    const nodeModuleWarned = new Set();
    const base64ArrayBufferMock = {
        encode: function (arraybuffer) {
            const bytes = new Uint8Array(arraybuffer);
            let binary = '';
            const chunkSize = 0x8000;
            for (let i = 0; i < bytes.length; i += chunkSize) {
                binary += String.fromCharCode.apply(null, Array.prototype.slice.call(bytes.subarray(i, i + chunkSize)));
            }
            return window.btoa(binary);
        },
        decode: function (base64) {
            const binary = window.atob(base64);
            const bytes = new Uint8Array(binary.length);
            for (let i = 0; i < binary.length; i++) {
                bytes[i] = binary.charCodeAt(i);
            }
            return bytes.buffer;
        },
    };
    const requestUnavailableStub = function () {
        throw new Error('[editor-stub-preload] request module is unavailable in browser scene stub');
    };
    requestUnavailableStub.head = function (_url, cb) {
        const err = new Error('[editor-stub-preload] request.head is unavailable in browser scene stub');
        console.error(err);
        if (typeof cb === 'function') cb(err);
    };

    window.require = function (name) {
        if (window.require.cache[name]) {
            return window.require.cache[name].exports;
        }

        if (name === 'fs' || name === 'fs-extra') {
            return fsMock;
        }
        if (stubFixEnabled && name === 'path') {
            return pathMock;
        }
        if (stubFixEnabled && name === 'globby') {
            return globbyMock;
        }
        if (stubFixEnabled && name === 'base64-arraybuffer') {
            return base64ArrayBufferMock;
        }
        if (stubFixEnabled && (name === 'socket.io' || name === 'ws' || name === 'sharp')) {
            if (!nodeModuleWarned.has(name)) {
                nodeModuleWarned.add(name);
                console.warn(`[editor-stub-preload] Node module '${name}' is not available in browser scene stub; returning null`);
            }
            return null;
        }
        if (stubFixEnabled && name === 'request') {
            if (!nodeModuleWarned.has(name)) {
                nodeModuleWarned.add(name);
                console.warn('[editor-stub-preload] Node module \'request\' is only stubbed for import compatibility; calling it throws');
            }
            return requestUnavailableStub;
        }

        if (name.endsWith('.js') || name.includes('\\') || name.includes('/')) {
            try {
                const buf = fsMock.readFileSync(name);
                const decoder = new TextDecoder('utf-8');
                const content = decoder.decode(buf);
                const module = { exports: {} };
                const wrapper = new Function('exports', 'require', 'module', '__filename', '__dirname', content);

                const dirname = name.includes('\\') ? name.substring(0, name.lastIndexOf('\\')) : name.substring(0, name.lastIndexOf('/'));
                wrapper(module.exports, window.require, module, name, dirname);

                window.require.cache[name] = module;
                return module.exports;
            } catch (e) {
                throw new Error('Failed to require dynamically ' + name + ': ' + e.message);
            }
        }

        throw new Error('Module ' + name + ' not found in editor-stub-preload require mock');
    };
    window.require.cache = {};
}

if (window.WebEnv.sceneEditorCceGlobalsFix !== false) {
    (function installSceneEditorCceGlobals() {
        function createEventEmitter() {
            const events = Object.create(null);
            function on(type, listener) {
                if (typeof listener !== 'function') return this;
                (events[type] || (events[type] = [])).push({ fn: listener, once: false });
                return this;
            }
            const emitter = {
                on: on,
                addListener: on,
                once: function (type, listener) {
                    if (typeof listener !== 'function') return emitter;
                    (events[type] || (events[type] = [])).push({ fn: listener, once: true });
                    return emitter;
                },
                off: function (type, listener) {
                    const list = events[type];
                    if (!list) return emitter;
                    events[type] = list.filter(function (entry) { return entry.fn !== listener; });
                    return emitter;
                },
                removeListener: function (type, listener) {
                    return emitter.off(type, listener);
                },
                emit: function (type) {
                    const list = events[type];
                    if (!list || list.length === 0) return false;
                    const args = Array.prototype.slice.call(arguments, 1);
                    const snapshot = list.slice();
                    for (let i = 0; i < snapshot.length; i++) {
                        const entry = snapshot[i];
                        if (entry.once) {
                            events[type] = (events[type] || []).filter(function (e) { return e !== entry; });
                        }
                        entry.fn.apply(emitter, args);
                    }
                    return snapshot.length > 0;
                },
                removeAllListeners: function (type) {
                    if (type === undefined) {
                        for (const k of Object.keys(events)) delete events[k];
                    } else {
                        delete events[type];
                    }
                    return emitter;
                },
                listenerCount: function (type) {
                    return events[type] ? events[type].length : 0;
                },
            };
            return emitter;
        }

        let warnedCameraResolve = false;
        function resolveEditorCameraComponent() {
            try {
                const cliObj = window.cli;
                const sceneApi = cliObj && cliObj.Scene;
                const cameraService = sceneApi && sceneApi.Camera;
                if (!cameraService) return undefined;
                if (typeof cameraService.getCamera === 'function') {
                    const viaMethod = cameraService.getCamera();
                    if (viaMethod) return viaMethod;
                }
                return cameraService.camera || cameraService._camera;
            } catch (err) {
                if (!warnedCameraResolve) {
                    warnedCameraResolve = true;
                    console.warn('[editor-stub-preload] cce.Camera._camera resolve failed, returning undefined for this read:', err);
                }
                return undefined;
            }
        }

        const cce = window.cce || (window.cce = {});
        if (!cce.Camera || typeof cce.Camera !== 'object') {
            cce.Camera = {};
        }
        if (!Object.prototype.hasOwnProperty.call(cce.Camera, '_camera') || typeof cce.Camera._camera === 'undefined') {
            Object.defineProperty(cce.Camera, '_camera', {
                configurable: true,
                enumerable: true,
                get: resolveEditorCameraComponent,
            });
        }
        if (!cce.Node || typeof cce.Node.emit !== 'function') {
            cce.Node = createEventEmitter();
        }
    })();
}
