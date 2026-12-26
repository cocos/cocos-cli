import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vm from 'vm';
import { execFileSync } from 'child_process';
import { PERF_SWITCH_DEFINITIONS, isPerfSwitchEnabled, refreshPerfSwitchCache } from '../perf-switches';

describe('fs-stat-wrapper-fastpath (F4)', () => {
    const ENV_KEY = PERF_SWITCH_DEFINITIONS.fsStatWrapperFastPath.key;
    const origValue = process.env[ENV_KEY];

    afterEach(() => {
        if (origValue === undefined) {
            delete process.env[ENV_KEY];
        } else {
            process.env[ENV_KEY] = origValue;
        }
        refreshPerfSwitchCache();
    });

    function loadBuildRuntimeCjsTextFn() {
        const cliRoot = path.resolve(__dirname, '..', '..', '..', '..');
        const buildScriptPath = path.join(cliRoot, 'workflow', 'build-bundle-compile.cjs');
        const src = fs.readFileSync(buildScriptPath, 'utf8');
        const start = src.indexOf('function buildRuntimeCjsText() {');
        const end = src.indexOf('\nfunction walkAst(', start);
        expect(start).toBeGreaterThanOrEqual(0);
        expect(end).toBeGreaterThan(start);
        const defaultMatch = src.match(/const FS_STAT_WRAPPER_FAST_PATH_DEFAULT = (true|false);/);
        expect(defaultMatch).not.toBeNull();
        const buildFn = vm.runInNewContext(`(${src.slice(start, end)})`, {
            nativeByBasename: {},
            nativePkgNames: {},
            wasmByBasename: {},
            FS_STAT_WRAPPER_FAST_PATH_DEFAULT: defaultMatch![1] === 'true',
        });
        return { buildFn, templateDefault: defaultMatch![1] === 'true' };
    }

    it('switch defaults to false and parses falsy values consistently', () => {
        expect(PERF_SWITCH_DEFINITIONS.fsStatWrapperFastPath.key).toBe('COCOS_PERF_FS_STAT_WRAPPER_FAST_PATH');
        expect(PERF_SWITCH_DEFINITIONS.fsStatWrapperFastPath.defaultEnabled).toBe(false);
        expect(PERF_SWITCH_DEFINITIONS.fsStatWrapperFastPath.defaultEnabled).toBe(loadBuildRuntimeCjsTextFn().templateDefault);

        delete process.env[ENV_KEY];
        refreshPerfSwitchCache();
        expect(isPerfSwitchEnabled('fsStatWrapperFastPath')).toBe(false);

        for (const v of ['0', 'false', 'off', 'no', 'OFF', 'No', ' false ']) {
            process.env[ENV_KEY] = v;
            refreshPerfSwitchCache();
            expect(isPerfSwitchEnabled('fsStatWrapperFastPath')).toBe(false);
        }
        for (const v of ['1', 'true', 'on', 'yes']) {
            process.env[ENV_KEY] = v;
            refreshPerfSwitchCache();
            expect(isPerfSwitchEnabled('fsStatWrapperFastPath')).toBe(true);
        }
    });

    it('generated runtime.cjs statSync/existsSync results are identical between OFF (=0) and ON (=1)', () => {
        const { buildFn } = loadBuildRuntimeCjsTextFn();
        const codeText: string = buildFn();

        const childScript = [
                "const fs = require('node:fs');",
                "const path = require('node:path');",
                "const rtDir = process.argv[1];",
                "require(path.join(rtDir, 'standalone', 'runtime.cjs'));",
                "const realTarget = path.join(rtDir, 'tools', 'ffprobe', 'ffprobe.exe');",
                "const fakeBase = path.join(rtDir, 'proj', 'node_modules', '@ffprobe-installer', 'win32-x64', 'ffprobe.exe');",
                "const fakeUpper = path.join(rtDir, 'proj', 'node_modules', '@FFPROBE-INSTALLER', 'WIN32-X64', 'FFPROBE.EXE');",
                "const fakeBad = path.join(rtDir, 'proj', 'node_modules', '@ffprobe-installer', 'missing-dir', 'ffprobe.exe');",
                "const normalFile = path.join(rtDir, 'normal.txt');",
                "fs.writeFileSync(normalFile, 'hello world');",
                "const r = {};",
                "r.statReal = fs.statSync(realTarget).size;",
                "r.statNormal1 = fs.statSync(normalFile).size;",
                "r.statNormalOpt = fs.statSync(normalFile, { throwIfNoEntry: false }).size;",
                "r.statMissingOpt = fs.statSync(path.join(rtDir, 'no-such-file'), { throwIfNoEntry: false }) === undefined;",
                "try { fs.statSync(path.join(rtDir, 'no-such-file')); r.missingThrew = 'no'; } catch (e) { r.missingThrew = e && e.code; }",
                "r.existsNormal = fs.existsSync(normalFile);",
                "r.existsMissing = fs.existsSync(path.join(rtDir, 'no-such-file'));",
                "r.existsFakeFf = fs.existsSync(fakeBase);",
                "r.existsFakeUpper = fs.existsSync(fakeUpper);",
                "r.statFakeFf = fs.statSync(fakeBase).size;",
                "r.statFakeUpper = fs.statSync(fakeUpper).size;",
                "try { fs.statSync(fakeBase); r.fakeStatErr = 'no'; } catch (e) { r.fakeStatErr = e && e.code; }",
                "r.existsFakeBad = fs.existsSync(fakeBad);",
                "try { r.fakeBadStatSize = fs.statSync(fakeBad, { throwIfNoEntry: false }).size; } catch (e) { r.fakeBadStatSize = 'threw:' + (e && e.code); }",
                "r.statBuf = fs.statSync(Buffer.from(normalFile)).size;",
                "fs.unlinkSync(realTarget);",
                "r.afterUnlinkExistsFakeFf = fs.existsSync(fakeBase);",
                "r.afterUnlinkStatFakeOpt = fs.statSync(fakeBase, { throwIfNoEntry: false }) === undefined;",
                "try { fs.statSync(fakeBase); r.afterUnlinkStatThrew = 'no'; } catch (e) { r.afterUnlinkStatThrew = e && e.code; }",
                "process.stdout.write('\\n__RESULT_JSON__' + JSON.stringify(r));",
            ].join('\n');

        const runChild = (val: string) => {
            const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'w117-rt-'));
            try {
                fs.mkdirSync(path.join(tmp, 'standalone'), { recursive: true });
                fs.writeFileSync(path.join(tmp, 'standalone', 'runtime.cjs'), codeText, 'utf8');
                fs.mkdirSync(path.join(tmp, 'tools', 'ffprobe'), { recursive: true });
                const realTarget = path.join(tmp, 'tools', 'ffprobe', 'ffprobe.exe');
                fs.writeFileSync(realTarget, Buffer.from('dummy-ffprobe-binary-content-123'));

                const out = execFileSync(process.execPath, ['-e', childScript, tmp], {
                    env: { ...process.env, [ENV_KEY]: val },
                    encoding: 'utf8',
                    stdio: ['ignore', 'pipe', 'pipe'],
                });
                const markerCount = out.split('[fs-stat-wrapper-fastpath] active').length - 1;
                const idx = out.lastIndexOf('__RESULT_JSON__');
                expect(idx).toBeGreaterThanOrEqual(0);
                const parsed = JSON.parse(out.slice(idx + '__RESULT_JSON__'.length));
                return { markerCount, parsed };
            } finally {
                try {
                    fs.rmSync(tmp, { recursive: true, force: true });
                } catch (err) {
                    console.warn(`[fs-stat-wrapper-fastpath-test] cleanup failed for ${tmp}:`, (err as Error)?.message || String(err));
                }
            }
        };

        const off = runChild('0');
        const on = runChild('1');

        expect(off.markerCount).toBe(0);
        expect(on.markerCount).toBe(1);
        expect(on.parsed).toEqual(off.parsed);
        expect(on.parsed.statFakeFf).toBe(Buffer.byteLength('dummy-ffprobe-binary-content-123'));
        expect(on.parsed.existsFakeFf).toBe(true);
        expect(on.parsed.existsFakeUpper).toBe(true);
        expect(on.parsed.statFakeUpper).toBe(Buffer.byteLength('dummy-ffprobe-binary-content-123'));
        expect(on.parsed.afterUnlinkExistsFakeFf).toBe(false);
        expect(on.parsed.afterUnlinkStatFakeOpt).toBe(true);
        expect(on.parsed.afterUnlinkStatThrew).toBe('ENOENT');
    });
});
