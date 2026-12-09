/**
 * 分发出去的文件里不能带打包机器上的目录（源码目录、引擎目录、用户主目录）。
 *
 * 打包前把要打进压缩包的文件全部查一遍：
 * - 本机编译的原生模块（.node）里的调试信息记着编译时的目录，去掉调试信息后再打包，磁盘上的文件不动；
 * - 其余任何文件里出现这些目录都报错，不打包。
 */
'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');

async function mapLimit(items, action, concurrency = 16) {
    let cursor = 0;
    const results = new Array(items.length);
    await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
        while (cursor < items.length) {
            const index = cursor++;
            results[index] = await action(items[index]);
        }
    }));
    return results;
}

/** 这台机器上不能出现在产物里的目录：给出的目录（含解析链接后的真实位置）和用户主目录 */
function machineDirectories(directories, { home = os.homedir() } = {}) {
    const result = [];
    const add = (directory, trailing) => {
        if (!directory) return;
        const resolved = path.resolve(directory);
        if (path.parse(resolved).root === resolved) return;
        for (const candidate of new Set([resolved, fs.existsSync(resolved) ? fs.realpathSync.native(resolved) : resolved])) {
            result.push(trailing ? candidate + path.sep : candidate);
        }
    };
    for (const directory of directories) add(directory, false);
    // 主目录带上结尾的分隔符，免得 /root 这类短名字误中普通文字
    add(home, true);
    return [...new Set(result)];
}

/** 一个目录在文件里可能的写法：原样、正斜杠、JSON 里转义的反斜杠、file:// 地址；Windows 盘符大小写都算 */
function spellings(directory) {
    const forms = new Set();
    const drive = /^[A-Za-z]:/.test(directory);
    for (const base of drive ? [directory[0].toUpperCase() + directory.slice(1), directory[0].toLowerCase() + directory.slice(1)] : [directory]) {
        forms.add(base);
        forms.add(base.replace(/\\/g, '/'));
        if (base.includes('\\')) forms.add(base.replace(/\\/g, '\\\\'));
        const url = pathToFileURL(base).href;
        forms.add(base.endsWith(path.sep) && !url.endsWith('/') ? `${url}/` : url);
    }
    return [...forms];
}

async function readContent(file) {
    return file.content ?? fsp.readFile(file.source);
}

/** 每个含有这些目录的文件，和它含有的那个写法 */
async function findMachinePaths(files, directories) {
    const needles = [...new Set(directories.flatMap(spellings))].map(text => ({ text, bytes: Buffer.from(text) }));
    const hits = await mapLimit(files, async file => {
        const content = await readContent(file);
        const needle = needles.find(candidate => content.includes(candidate.bytes));
        return needle && { path: file.path, text: needle.text };
    });
    return hits.filter(Boolean).sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
}

const MACHO = new Set(['feedface', 'feedfacf', 'cefaedfe', 'cffaedfe', 'cafebabe']);

/** macOS 上的原生模块：strip -S -x 去掉调试符号表和局部符号，导出符号和签名都保留 */
function stripMachO(source) {
    if (process.platform !== 'darwin') return undefined;
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'strip-'));
    try {
        const output = path.join(directory, path.basename(source));
        execFileSync('strip', ['-S', '-x', '-o', output, source], { stdio: 'pipe' });
        return fs.readFileSync(output);
    } finally {
        fs.rmSync(directory, { recursive: true, force: true });
    }
}

/** Windows 上的原生模块：调试目录里记着 PDB 的完整路径，只留文件名。加载时不读这一项 */
function clearPdbPaths(content) {
    const result = Buffer.from(content);
    let changed = false;
    for (let at = result.indexOf('RSDS'); at >= 0; at = result.indexOf('RSDS', at + 4)) {
        // RSDS、16 字节 GUID、4 字节 age，后面是以 0 结尾的路径
        const start = at + 24;
        const end = result.indexOf(0, start);
        if (end < 0) break;
        const recorded = result.toString('latin1', start, end);
        if (!/\.pdb$/i.test(recorded) || !/[\\/]/.test(recorded)) continue;
        const name = Buffer.from(recorded.split(/[\\/]/).pop(), 'latin1');
        result.fill(0, start, end);
        name.copy(result, start);
        changed = true;
    }
    return changed ? result : undefined;
}

/** 去掉原生模块里的调试信息；不是原生模块或去不掉时返回 undefined */
async function stripDebugInfo(file) {
    if (!/\.node$/i.test(file.path) || !file.source) return undefined;
    const content = await readContent(file);
    if (MACHO.has(content.subarray(0, 4).toString('hex'))) return stripMachO(file.source);
    if (content.toString('latin1', 0, 2) === 'MZ') return clearPdbPaths(content);
    return undefined;
}

/**
 * 打包前的检查。含有这些目录的原生模块换成去掉调试信息的内容（file.content），
 * 其余仍含有这些目录的文件一律报错。
 */
async function scrubMachinePaths(files, directories, { what = 'archive' } = {}) {
    const byPath = new Map(files.map(file => [file.path, file]));
    const stripped = [];
    for (const hit of await findMachinePaths(files, directories)) {
        const file = byPath.get(hit.path);
        const content = await stripDebugInfo(file);
        if (!content) continue;
        file.content = content;
        file.bytes = content.length;
        stripped.push(file.path);
    }
    const left = await findMachinePaths(files, directories);
    if (left.length) {
        throw new Error(`${left.length} files of the ${what} contain directories of this machine, which must not be distributed:\n  `
            + left.slice(0, 30).map(hit => `${hit.path}  (${hit.text})`).join('\n  ')
            + (left.length > 30 ? `\n  … ${left.length - 30} more` : ''));
    }
    return { stripped };
}

module.exports = { machineDirectories, spellings, findMachinePaths, clearPdbPaths, stripDebugInfo, scrubMachinePaths };
