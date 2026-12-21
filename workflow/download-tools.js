const fs = require('fs');
const { createHash, randomUUID } = require('node:crypto');
const path = require('path');
const https = require('https');
const { pipeline } = require('node:stream/promises');
const http = require('http');
const { execFileSync } = require('child_process');
const { assertToolDirectory, installedDigest, matchesInstallation, writeManifest } = require('./tool-integrity');
const { windowsTar } = require('./utils');

// 工具配置
const tools = {
    win32: [
        {
            url: 'https://download.cocos.com/CocosSDK/tools/unzip.exe',
            sha256: '2122557d350fd1c59fb0ef32125330bde673e9331eb9371b454c2ad2d82091ac',
            dist: 'unzip.exe',
            requiredFile: 'unzip.exe',
        },
        {
            url: 'https://download.cocos.com/CocosSDK/tools/PVRTexToolCLI_win32_20251028.zip',
            sha256: '27fc256847cb6d0e5b155cf0400aa6ffa6e56af15b08cf4bd6ed81fa5222756a',
            dist: 'PVRTexTool_win32',
            requiredFile: 'PVRTexToolCLI.exe',
            essential: true,
        },
        {
            url: 'https://download.cocos.com/CocosSDK/tools/mali_win32.zip',
            sha256: '6c157698f9e43267e08d995160ce5e121a3432732d021d3ae57a450c3672e47d',
            dist: 'mali_win32',
            requiredFile: 'etcpack.exe',
            essential: true,
        },
        {
            url: 'https://download.cocos.com/CocosSDK/tools/libwebp_win32.zip',
            sha256: 'e012f17d148e9bc0985ae1987c64df93efd7b68b28408dc1d87292fa64a55351',
            dist: 'libwebp_win32',
            requiredFile: 'bin/cwebp.exe',
            essential: true,
        },
        {
            url: 'https://download.cocos.com/CocosSDK/tools/openSSLWin64.zip',
            sha256: '7fff2b822a74f11835e7bd3c0e686cb20a669dc8ca1e80d5e512d9ce5a1038cf',
            dist: 'openSSLWin64',
            requiredFile: 'bin/openssl.exe',
        },
        {
            url: 'https://download.cocos.com/CocosSDK/tools/astcenc/astcenc-win32-5.2.0-250220.zip',
            sha256: 'b048ca840c909e98d3acdcdbfe130dd335f89b0886985705ef92e657f9e48533',
            dist: 'astc-encoder',
            requiredFile: 'astcenc.exe',
            essential: true,
        },
        {
            url: 'https://download.cocos.com/CocosSDK/tools/xiaomi-pack-tools-win32-202404.zip',
            sha256: '0b3afd10061690ef1f0f04c51f38a6ecfe30982e152fe3dbb366726c977569c7',
            dist: 'xiaomi-pack-tools',
            requiredFile: 'package.json',
        },
        {
            url: 'https://download.cocos.com/CocosSDK/tools/lightmap-tools-win32-230525.zip',
            sha256: '4b5e3c1d4c429ac8d1b828da7b580946d7b5189c9496a4a478a9cc711a079001',
            dist: 'lightmap-tools',
            requiredFile: 'LightFX.exe',
            essential: true,
        },
        {
            url: 'https://download.cocos.com/CocosSDK/tools/uvunwrap_win32_221025.zip',
            sha256: '397ae7dd4aeddb1163b8f6744f9fe2c955810c3358b8336685b3f4e01e4639c6',
            dist: 'LightFX',
            requiredFile: 'uvunwrap.exe',
            essential: true,
        },
        {
            url: 'https://download.cocos.com/CocosSDK/tools/cmft_win32_x64-20230323.zip',
            sha256: '56b7d214a43838793be6c89ef1336c23cb15e67e50b47b3b6b8ea713aa3db502',
            dist: 'cmft',
            requiredFile: 'cmftRelease64.exe',
            essential: true,
        },
        {
            url: 'https://download.cocos.com/CocosSDK/tools/cmake-4.4.2-windows-x86_64-cli.zip',
            sha256: 'd1f9f8a5bd296a32445abd23480046f14df9eb47dea76a365d2eb0d3bd6bc1b1',
            source: {
                url: 'https://download.cocos.com/CocosSDK/tools/cmake-4.4.2-windows-x86_64.zip',
                sha256: 'd488edf80097f9756f7e09d4ff54a74a028af27ddb63a0a9f8cfe78cb89d322f',
            },
            dist: 'cmake',
            requiredFile: 'bin/cmake.exe',
            essential: true,
        },
        // 注意：windows-process-tree 的 URL 可能已失效，暂时注释
        // {
        //     url: 'http://ftp.cocos.org/TestBuilds/Editor-3d/npm/windows-process-tree-0.6.0-28.0.0_win32.zip',
        //     dist: 'windows-process-tree',
        // }
    ],
    darwin: [
        {
            url: 'https://download.cocos.com/CocosSDK/tools/PVRTexToolCLI_darwin_20251028.zip',
            sha256: 'f9fbc9c4c06821d3c0a73fff491f07a84069269c34f9518dd94640e73956c69a',
            dist: 'PVRTexTool_darwin',
            requiredFile: 'PVRTexToolCLI',
            essential: true,
        },
        {
            url: 'https://download.cocos.com/CocosSDK/tools/mali_darwin.zip',
            sha256: 'ba4a5805513824823bf33f4d2e6d96666501544dca85749d4d1c85511187a29d',
            dist: 'mali_darwin',
            requiredFile: 'etcpack',
            essential: true,
        },
        {
            url: 'https://download.cocos.com/CocosSDK/tools/libwebp-1.4.0-mac-universal.zip',
            sha256: '3a08efdc7ba1b513f15ef9a7cb80c4b9ad8bc4a57ced4d8c6ff4145677fd85fa',
            dist: 'libwebp_darwin',
            requiredFile: 'bin/cwebp',
            essential: true,
        },
        {
            url: 'https://download.cocos.com/CocosSDK/tools/astcenc/astcenc-darwin-5.2.0-250220.zip',
            sha256: 'c950b11cb97734f80f341c725ef018c0eadbafe77862c0ec4df41a9bf551d820',
            dist: 'astc-encoder',
            requiredFile: 'astcenc',
            essential: true,
        },
        {
            url: 'https://download.cocos.com/CocosSDK/tools/xiaomi-pack-tools-darwin-202404.zip',
            sha256: '6e62fbc1169d00c5ce8cbe9ecc732477650d4614c8fa5788879dd5985ccee97e',
            dist: 'xiaomi-pack-tools',
            requiredFile: 'package.json',
        },
        {
            url: 'https://download.cocos.com/CocosSDK/tools/lightmap-tools-darwin-20241217.zip',
            sha256: 'e758ec83fe9f73f49193a4387018ec4ad9eeac8ddd615897de884091bd809e6e',
            dist: 'lightmap-tools',
            requiredFile: 'LightFX',
            essential: true,
        },
        {
            url: 'https://download.cocos.com/CocosSDK/tools/uvunwrap_darwin_20241217.zip',
            sha256: 'efacc8fdf347e8673fb65dfb0ad22c16870fcb1df4ef5b5966418044b6ad5d70',
            dist: 'LightFX',
            requiredFile: 'uvunwrap',
            essential: true,
        },
        {
            url: 'https://download.cocos.com/CocosSDK/tools/cmft-darwin-20231124.zip',
            sha256: '9172228e35c87e4677aa0d07724fa54313da1f97d19d9cec7f318fb9235b128e',
            dist: 'cmft',
            requiredFile: 'cmftRelease64',
            essential: true,
        },
        {
            url: 'https://download.cocos.com/CocosSDK/tools/cmake-4.4.2-macos-universal-cli.zip',
            sha256: '38805ceea2e19d5647ff024c31544616b5a6170d7acc18ea7fd998cb538c3e7c',
            source: {
                url: 'https://download.cocos.com/CocosSDK/tools/cmake-4.4.2-macos-universal.zip',
                sha256: '1b5c15807e1422957162279c3aab3dfd8e87b79764da2cc070ef0e258201e5ea',
            },
            dist: 'cmake',
            requiredFile: 'bin/cmake',
            essential: true,
        },
        {
            url: 'https://download.cocos.com/CocosSDK/tools/process-info-20231116-darwin.zip',
            sha256: 'e89fa48429595f6a99781d39649163efc76cb97046566de2ce2ba0700c5c13f9',
            dist: 'process-info',
            requiredFile: process.arch === 'arm64' ? 'mac_arm.node' : 'mac_x64.node',
        }
    ],
    common: [
        {
            url: 'https://download.cocos.com/CocosSDK/tools/quickgame-toolkit.zip',
            sha256: 'ba3b9c72c0507eb840adf892fa9b41cfb304c7c0a1113dd763915ed64979c3e8',
            dist: 'quickgame-toolkit',
            requiredFile: 'package.json',
        },
        {
            url: 'https://download.cocos.com/CocosSDK/tools/huawei-rpk-tools.zip',
            sha256: 'd35bb6fed2fe3703416d76654a9d62028b20bc4999b0ad1bd013f028cb344949',
            dist: 'huawei-rpk-tools',
            requiredFile: 'index.js',
        },
        {
            url: 'https://download.cocos.com/CocosSDK/tools/debug.keystore-201112.zip',
            sha256: '4eee025958612797984779e2c49bc4a810de58331e4d02b3ca1b0a658cf9f5d9',
            dist: 'keystore',
            requiredFile: 'debug.keystore',
        }
    ]
};

const platformVariantToolDirs = new Set(tools.win32
    .map(tool => tool.dist)
    .filter(dist => tools.darwin.some(tool => tool.dist === dist)));

function getToolsForPlatform(platform = process.platform) {
    return [...(tools[platform] || []), ...tools.common];
}

// Snapshot packing may refresh an existing full CMake installation in place.
function isKnownToolUrl(tool, url) {
    return [tool.url, tool.source?.url].some(origin => origin && (url === origin || url === origin.replace('https:', 'http:')));
}

function containsToolFiles(directory, requiredFile) {
    if (!fs.lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) return false;
    if (requiredFile) {
        let parent = directory;
        for (const part of requiredFile.split('/').slice(0, -1)) {
            parent = path.join(parent, part);
            if (!fs.lstatSync(parent, { throwIfNoEntry: false })?.isDirectory()) return false;
        }
        const file = fs.lstatSync(path.join(directory, requiredFile), { throwIfNoEntry: false });
        return Boolean(file?.isFile() && file.size > 0);
    }
    return fs.readdirSync(directory, { withFileTypes: true }).some(entry => {
        if (entry.name === '__MACOSX' || entry.name === '.DS_Store') return false;
        const file = path.join(directory, entry.name);
        if (entry.isDirectory()) return containsToolFiles(file);
        return entry.isFile() && fs.statSync(file).size > 0;
    });
}

// 工具类
class ToolDownloader {
    constructor({ execFile = execFileSync, projectRoot = path.dirname(__dirname) } = {}) {
        this.execFile = execFile;
        this.scriptDir = __dirname;
        this.projectRoot = path.resolve(projectRoot);
        this.toolsDir = path.join(this.projectRoot, 'static', 'tools');
        this.tempDir = path.join(this.projectRoot, '.temp');
        this.platform = process.platform;
        this.minimal = process.argv.includes('--minimal');
        this.manifestPath = path.join(this.toolsDir, 'manifest.json');

        if (this.minimal) {
            console.log('🚀 正在以最小依赖模式 (minimal) 运行，仅下载测试必需工具...');
        }

        // 加载已存在的 manifest（如果存在）
        this.manifest = this.loadManifestLocalFile();
        this.manifestDirty = Object.hasOwn(this.manifest, 'Python27-win32');
        delete this.manifest['Python27-win32'];
    }

    // 确保目录存在
    ensureDir(dirPath) {
        if (!fs.existsSync(dirPath)) {
            fs.mkdirSync(dirPath, { recursive: true });
            console.log(`📁 创建目录: ${path.relative(this.projectRoot, dirPath)}`);
        }
    }

    // Check each directory before following any path through the workspace.
    checkPaths(target) {
        assertToolDirectory(this.projectRoot, this.toolsDir);
        assertToolDirectory(this.projectRoot, this.tempDir);
        if (target) {
            if (path.dirname(path.resolve(target)) !== path.resolve(this.toolsDir)) throw Error('Invalid tool destination: ' + target);
            assertToolDirectory(this.projectRoot, target);
        }
    }

    loadManifestLocalFile() {
        this.checkPaths();
        if (fs.lstatSync(this.manifestPath, { throwIfNoEntry: false })?.isFile()) {
            try {
                const data = fs.readFileSync(this.manifestPath, 'utf-8');
                const manifest = JSON.parse(data);
                return manifest && typeof manifest === 'object' && !Array.isArray(manifest) ? manifest : {};
            } catch (error) {
                console.warn(`⚠️  无法读取 manifest.json: ${error.message}`);
                return {};
            }
        }
        return {};
    }

    recordTool(tool, installedSha256) {
        this.manifest[tool.dist] = { url: tool.url, sha256: tool.sha256, installedSha256, timestamp: new Date().toISOString() };
        this.manifestDirty = true;
    }

    saveManifest() { // 先写临时文件，再 rename，避免写入一半导致文件损坏
        this.checkPaths();
        writeManifest(this.manifestPath, JSON.stringify(this.manifest, null, 2));
        console.log(`📝 更新 manifest.json`);
    }

    // 下载文件（带重试机制）
    async downloadFile(url, destPath, retries = 3, expectedSha256) {
        for (let attempt = 1; attempt <= retries; attempt++) {
            const partial = destPath + '.' + randomUUID() + '.part';
            try {
                await this._downloadFileSingle(url, partial);
                if (expectedSha256) {
                    const hash = createHash('sha256');
                    for await (const chunk of fs.createReadStream(partial)) hash.update(chunk);
                    if (hash.digest('hex') !== expectedSha256) throw new Error('Tool SHA-256 mismatch: ' + path.basename(destPath));
                }
                const size = fs.statSync(partial).size;
                fs.renameSync(partial, destPath);
                console.log(`Downloaded ${path.basename(destPath)} (${this.formatBytes(size)})`);
                return; // 成功则退出
            } catch (error) {
                // 清理失败的文件
                fs.rmSync(partial, { force: true });
                if (error.statusCode === 404) throw error;
                console.log(`\n⚠️  下载失败 (尝试 ${attempt}/${retries}): ${error.message}`);

                if (attempt === retries) {
                    throw error; // 最后一次尝试失败，抛出错误
                }

                // 等待一段时间后重试
                const delay = Math.min(1000 * Math.pow(2, attempt - 1), 5000);
                console.log(`⏳ ${delay}ms 后重试...`);
                await new Promise(resolve => setTimeout(resolve, delay));
            }
        }
    }

    // 单次下载文件
    async _downloadFileSingle(url, destPath, redirects = 0) {
        const address = new URL(url);
        if (!['http:', 'https:'].includes(address.protocol)) throw new Error('Unsupported tool URL protocol');
        const transport = address.protocol === 'https:' ? https : http;
        const response = await new Promise((resolve, reject) => {
            const request = transport.get(address, resolve);
            request.on('error', reject);
            request.setTimeout(120000, () => request.destroy(new Error('Tool download timed out')));
        });
        if (response.statusCode !== 200) {
            response.resume();
            if ([301, 302, 303, 307, 308].includes(response.statusCode) && response.headers.location) {
                if (redirects >= 5) throw new Error('Too many tool download redirects');
                const next = new URL(response.headers.location, address);
                if (address.protocol === 'https:' && next.protocol !== 'https:') throw new Error('Insecure tool download redirect');
                return this._downloadFileSingle(next, destPath, redirects + 1);
            }
            throw Object.assign(new Error(`HTTP ${response.statusCode}: ${response.statusMessage}`), { statusCode: response.statusCode });
        }
        // Wait for the file to close and propagate interrupted responses and disk errors to the retry loop.
        await pipeline(response, fs.createWriteStream(destPath, { flags: 'wx' }));
        if (!fs.statSync(destPath).size) throw new Error('Empty tool download: ' + path.basename(destPath));
    }

    // 解压文件
    async extractFile(zipPath, extractDir, requiredFile) {
        console.log(`📦 解压: ${path.basename(zipPath)}`);

        this.checkPaths(extractDir);
        const root = fs.realpathSync.native(this.toolsDir);
        const target = path.resolve(extractDir);
        if (path.relative(root, fs.realpathSync.native(path.dirname(target))) !== '' || target === path.dirname(target)) {
            throw new Error(`Invalid tool destination: ${target}`);
        }
        const options = { stdio: 'pipe', maxBuffer: 50 * 1024 * 1024 };
        const archive = path.resolve(zipPath);
        const extractors = this.platform === 'win32' ? [
            ['tar.exe', dir => this.execFile(windowsTar, ['-xf', archive, '-C', dir], options)],
            ['Expand-Archive', dir => this.execFile('powershell.exe', [
                '-NoProfile', '-NonInteractive', '-Command',
                'Expand-Archive -LiteralPath $env:COCOS_TOOL_ARCHIVE -DestinationPath $env:COCOS_TOOL_OUTPUT -Force -ErrorAction Stop',
            ], { ...options, env: { ...process.env, COCOS_TOOL_ARCHIVE: archive, COCOS_TOOL_OUTPUT: dir } })],
        ] : [
            ['unzip', dir => this.execFile('unzip', ['-o', archive, '-d', dir], options)],
        ];

        const failures = [];
        for (const [name, extract] of extractors) {
            const staging = fs.mkdtempSync(path.join(this.toolsDir, '.extract-'));
            try {
                let digest;
                try {
                    extract(staging);
                    if (!containsToolFiles(staging, requiredFile)) {
                        throw new Error(requiredFile ? `Missing or empty ${requiredFile}` : 'Tool directory contains no nonempty files');
                    }
                    digest = await this.verifyStagedTool(staging);
                } catch (error) {
                    const failure = `${name}: ${error.message}`;
                    failures.push(failure);
                    console.warn(`⚠️ 解压校验失败: ${failure}`);
                    continue;
                }

                this.installDirectory(staging, target);
                console.log(`✅ 解压完成 (${name}): ${path.basename(zipPath)}`);
                return digest;
            } finally {
                this.checkPaths(staging);
                if (fs.existsSync(staging) && path.dirname(fs.realpathSync.native(staging)) === root) {
                    fs.rmSync(staging, { recursive: true, force: true });
                }
            }
        }
        throw new Error(`解压失败: ${failures.join(' | ')}`);
    }

    // 格式化字节数
    formatBytes(bytes) {
        if (bytes === 0) return '0 B';
        const k = 1024;
        const sizes = ['B', 'KB', 'MB', 'GB'];
        const i = Math.floor(Math.log(bytes) / Math.log(k));
        return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
    }

    // 检查解压工具是否可用
    checkExtractTools() {
        if (this.platform === 'win32') {
            try {
                this.execFile(windowsTar, ['--version'], { stdio: 'pipe' });
                return true;
            } catch { /* PowerShell is available on older Windows installations. */ }
        }
        try {
            if (this.platform === 'win32') {
                this.execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'Get-Command Expand-Archive -ErrorAction Stop'], { stdio: 'pipe' });
            } else {
                this.execFile('which', ['unzip'], { stdio: 'pipe' });
            }
            return true;
        } catch {
            return false;
        }
    }

    // 检查文件是否需要解压
    isArchiveFile(filePath) {
        const ext = path.extname(filePath).toLowerCase();
        return ['.zip', '.tar', '.gz', '.7z', '.rar'].includes(ext);
    }

    async verifyStagedTool(staging) {
        this.checkPaths(staging);
        if (this.platform === 'darwin') {
            try {
                this.execFile('chmod', ['-R', '+x', staging], { stdio: 'pipe' });
            } catch (err) {
                console.warn(`⚠️ 权限修复失败: ${err.message}`);
            }
        }
        return installedDigest(staging);
    }

    // Keep the previous install until the verified replacement is in place.
    installDirectory(staging, target) {
        this.checkPaths(target);
        this.checkPaths(staging);
        const previous = fs.existsSync(target) ? path.join(this.toolsDir, '.previous-' + randomUUID()) : undefined;
        if (previous) fs.renameSync(target, previous);
        try {
            fs.renameSync(staging, target);
        } catch (error) {
            if (previous) fs.renameSync(previous, target);
            throw error;
        }
        if (previous) {
            this.checkPaths(previous);
            fs.rmSync(previous, { recursive: true, force: true });
        }
    }

    async copyFile(sourcePath, targetDir, requiredFile) {
        this.checkPaths(targetDir);
        const staging = fs.mkdtempSync(path.join(this.toolsDir, '.extract-'));
        try {
            fs.copyFileSync(sourcePath, path.join(staging, path.basename(sourcePath)));
            if (!containsToolFiles(staging, requiredFile)) throw new Error('Missing or empty tool: ' + targetDir);
            const digest = await this.verifyStagedTool(staging);
            this.installDirectory(staging, targetDir);
            return digest;
        } finally {
            this.checkPaths(staging);
            fs.rmSync(staging, { recursive: true, force: true });
        }
    }

    async downloadTool(tool, destination) {
        try {
            await this.downloadFile(tool.url, destination, 3, tool.sha256);
        } catch (error) {
            // Before the slim ZIP is published, produce exactly the same bytes
            // from the pinned full distribution. Never mask a checksum failure.
            if (!tool.source || error.statusCode !== 404) throw error;
            console.log('Preparing bundled CMake from the full distribution');
            const source = destination + '.' + randomUUID() + '.source';
            try {
                await this.downloadFile(tool.source.url, source, 3, tool.source.sha256);
                const runtime = await require('./cmake-runtime').cmakeRuntime(await fs.promises.readFile(source));
                if (createHash('sha256').update(runtime).digest('hex') !== tool.sha256) {
                    throw new Error('CMake runtime SHA-256 mismatch');
                }
                await fs.promises.writeFile(source, runtime);
                fs.renameSync(source, destination);
            } finally {
                fs.rmSync(source, { force: true });
            }
        }
    }

    async processTool(tool, index, total) {
        const progress = `[${index + 1}/${total}]`;
        console.log(`\n${progress} 处理: ${tool.dist}`);

        try {
            // 生成文件路径
            const fileName = path.basename(tool.url);
            const tempFilePath = path.join(this.tempDir, fileName);
            const targetDir = path.join(this.toolsDir, tool.dist);

            this.checkPaths(targetDir);
            if (containsToolFiles(targetDir, tool.requiredFile)
                && await matchesInstallation(targetDir, tool, this.manifest[tool.dist])) {
                console.log('Reusing verified tool: ' + tool.dist);
                return { success: true, skipped: true };
            }

            await this.downloadTool(tool, tempFilePath);

            const digest = this.isArchiveFile(tempFilePath)
                ? await this.extractFile(tempFilePath, targetDir, tool.requiredFile)
                : await this.copyFile(tempFilePath, targetDir, tool.requiredFile);
            this.recordTool(tool, digest);
            try {
                fs.unlinkSync(tempFilePath);
            } catch (error) {
                console.warn(`⚠️ 无法清理下载文件: ${fileName}`, error.message);
            }

            console.log(`✅ ${tool.dist} 处理完成`);

            // 在 CI 环境下打印目录结构，方便调试
            if (process.env.GITHUB_ACTIONS) {
                try {
                    const files = fs.readdirSync(targetDir);
                    console.log(`🔎 [${tool.dist}] 目录内容: ${files.join(', ')}`);
                } catch {}
            }

            return { success: true, skipped: false };

        } catch (error) {
            console.error(`❌ ${tool.dist} 处理失败:`, error.message);
            return { success: false, error: error.message };
        }
    }

    // 清理临时目录
    cleanupTempDir() {
        if (fs.existsSync(this.tempDir)) {
            try {
                const files = fs.readdirSync(this.tempDir);
                if (files.length === 0) {
                    fs.rmdirSync(this.tempDir);
                    console.log('🧹 清理临时目录');
                } else {
                    console.log(`⚠️  临时目录中还有 ${files.length} 个文件未清理`);
                }
            } catch (error) {
                console.log(`⚠️  清理临时目录失败: ${error.message}`);
            }
        }
    }

    // 主函数
    async run() {
        this.checkPaths();
        for (const tool of getToolsForPlatform(this.platform)) {
            if (!this.minimal || tool.essential) this.checkPaths(path.join(this.toolsDir, tool.dist));
        }
        console.log(`🖥️  当前平台: ${this.platform}`);

        // 检查解压工具
        if (!this.checkExtractTools()) {
            console.error('❌ 缺少解压工具，请安装 unzip (macOS/Linux)，或确保 tar.exe 或 PowerShell 可用 (Windows)');
            process.exit(1);
        }

        // 创建目录
        this.ensureDir(this.tempDir);
        this.ensureDir(this.toolsDir);

        // 获取工具列表
        let allTools = getToolsForPlatform(this.platform);

        if (this.minimal) {
            allTools = allTools.filter(tool => tool.essential);
        }

        console.log(`📋 需要下载 ${allTools.length} 个工具文件\n`);

        let successCount = 0;
        let skipCount = 0;
        let failCount = 0;

        // 处理每个工具
        for (let i = 0; i < allTools.length; i++) {
            const result = await this.processTool(allTools[i], i, allTools.length);

            if (result.success) {
                if (result.skipped) {
                    skipCount++;
                } else {
                    successCount++;
                }
            } else {
                failCount++;
            }
        }

        // 仅在 manifest 有变化时保存（新建基线或下载成功）
        if (this.manifestDirty) {
            this.saveManifest();
        }
        // 清理临时目录
        this.cleanupTempDir();

        // 显示统计信息
        console.log(`\n🎉 处理完成!`);
        console.log(`✅ 成功: ${successCount}`);
        console.log(`⏭️ 跳过: ${skipCount}`);
        console.log(`❌ 失败: ${failCount}`);

        if (failCount > 0) {
            if (process.env.COCOS_STRICT_TOOL_DOWNLOADS === 'true') {
                throw new Error(`${failCount} 个工具下载失败`);
            }
            console.log(`\n💡 提示:`);
            console.log(`   - 失败的下载可能是网络问题或文件不存在`);
            console.log(`   - 可以重新运行脚本重试: npm run download-tools`);
            console.log(`   - 某些工具可能不是必需的，可以继续使用其他功能`);

            // 不强制退出，让用户决定是否继续
            console.log(`\n⚠️  有 ${failCount} 个工具下载失败，但脚本将继续完成`);
        } else {
            console.log(`\n🎊 所有工具下载成功！`);
        }
    }
}

// 运行脚本
if (require.main === module) {
    const downloader = new ToolDownloader();
    downloader.run().catch((error) => {
        console.error('❌ 脚本执行失败:', error.message);
        process.exit(1);
    });
}

module.exports = { ToolDownloader, getToolsForPlatform, isKnownToolUrl, platformVariantToolDirs };
