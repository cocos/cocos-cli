const fs = require('fs');
const path = require('path');
const https = require('https');
const { pipeline } = require('node:stream/promises');
const http = require('http');
const { execFileSync } = require('child_process');
const { windowsTar } = require('./utils');

// 工具配置
const tools = {
    win32: [
        {
            url: 'http://download.cocos.com/CocosSDK/tools/unzip.exe',
            dist: 'unzip.exe',
            requiredFile: 'unzip.exe',
        },
        {
            url: 'http://download.cocos.com/CocosSDK/tools/PVRTexToolCLI_win32_20251028.zip',
            dist: 'PVRTexTool_win32',
            requiredFile: 'PVRTexToolCLI.exe',
            essential: true,
        },
        {
            url: 'http://download.cocos.com/CocosSDK/tools/mali_win32.zip',
            dist: 'mali_win32',
            requiredFile: 'etcpack.exe',
            essential: true,
        },
        {
            url: 'http://download.cocos.com/CocosSDK/tools/libwebp_win32.zip',
            dist: 'libwebp_win32',
            requiredFile: 'bin/cwebp.exe',
            essential: true,
        },
        {
            url: 'http://download.cocos.com/CocosSDK/tools/openSSLWin64.zip',
            dist: 'openSSLWin64',
            requiredFile: 'bin/openssl.exe',
        },
        {
            url: 'http://download.cocos.com/CocosSDK/tools/Python27-win32.zip',
            dist: 'Python27-win32',
            requiredFile: 'Python27/python.exe',
        },
        {
            url: 'http://download.cocos.com/CocosSDK/tools/astcenc/astcenc-win32-5.2.0-250220.zip',
            dist: 'astc-encoder',
            requiredFile: 'astcenc.exe',
            essential: true,
        },
        {
            url: 'http://download.cocos.com/CocosSDK/tools/xiaomi-pack-tools-win32-202404.zip',
            dist: 'xiaomi-pack-tools',
            requiredFile: 'package.json',
        },
        {
            url: 'http://download.cocos.com/CocosSDK/tools/lightmap-tools-win32-230525.zip',
            dist: 'lightmap-tools',
            requiredFile: 'LightFX.exe',
            essential: true,
        },
        {
            url: 'http://download.cocos.com/CocosSDK/tools/uvunwrap_win32_221025.zip',
            dist: 'LightFX',
            requiredFile: 'uvunwrap.exe',
            essential: true,
        },
        {
            url: 'http://download.cocos.com/CocosSDK/tools/cmft_win32_x64-20230323.zip',
            dist: 'cmft',
            requiredFile: 'cmftRelease64.exe',
            essential: true,
        },
        {
            url: 'http://download.cocos.com/CocosSDK/tools/cmake-4.4.2-windows-x86_64.zip',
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
            url: 'http://download.cocos.com/CocosSDK/tools/PVRTexToolCLI_darwin_20251028.zip',
            dist: 'PVRTexTool_darwin',
            requiredFile: 'PVRTexToolCLI',
            essential: true,
        },
        {
            url: 'http://download.cocos.com/CocosSDK/tools/mali_darwin.zip',
            dist: 'mali_darwin',
            requiredFile: 'etcpack',
            essential: true,
        },
        {
            url: 'http://download.cocos.com/CocosSDK/tools/libwebp-1.4.0-mac-universal.zip',
            dist: 'libwebp_darwin',
            requiredFile: 'bin/cwebp',
            essential: true,
        },
        {
            url: 'http://download.cocos.com/CocosSDK/tools/astcenc/astcenc-darwin-5.2.0-250220.zip',
            dist: 'astc-encoder',
            requiredFile: 'astcenc',
            essential: true,
        },
        {
            url: 'http://download.cocos.com/CocosSDK/tools/xiaomi-pack-tools-darwin-202404.zip',
            dist: 'xiaomi-pack-tools',
            requiredFile: 'package.json',
        },
        {
            url: 'http://download.cocos.com/CocosSDK/tools/lightmap-tools-darwin-20241217.zip',
            dist: 'lightmap-tools',
            requiredFile: 'LightFX',
            essential: true,
        },
        {
            url: 'http://download.cocos.com/CocosSDK/tools/uvunwrap_darwin_20241217.zip',
            dist: 'LightFX',
            requiredFile: 'uvunwrap',
            essential: true,
        },
        {
            url: 'http://download.cocos.com/CocosSDK/tools/cmft-darwin-20231124.zip',
            dist: 'cmft',
            requiredFile: 'cmftRelease64',
            essential: true,
        },
        {
            url: 'http://download.cocos.com/CocosSDK/tools/cmake-4.4.2-macos-universal.zip',
            dist: 'cmake',
            requiredFile: 'bin/cmake',
            essential: true,
        },
        {
            url: 'http://download.cocos.com/CocosSDK/tools/process-info-20231116-darwin.zip',
            dist: 'process-info',
            requiredFile: process.arch === 'arm64' ? 'mac_arm.node' : 'mac_x64.node',
        }
    ],
    common: [
        {
            url: 'http://download.cocos.com/CocosSDK/tools/quickgame-toolkit.zip',
            dist: 'quickgame-toolkit',
            requiredFile: 'package.json',
        },
        {
            url: 'http://download.cocos.com/CocosSDK/tools/huawei-rpk-tools.zip',
            dist: 'huawei-rpk-tools',
            requiredFile: 'index.js',
        },
        {
            url: 'http://download.cocos.com/CocosSDK/tools/debug.keystore-201112.zip',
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
    constructor({ execFile = execFileSync } = {}) {
        this.execFile = execFile;
        this.scriptDir = __dirname;
        this.projectRoot = path.dirname(this.scriptDir);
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
        this.manifestDirty = false;
    }

    // 确保目录存在
    ensureDir(dirPath) {
        if (!fs.existsSync(dirPath)) {
            fs.mkdirSync(dirPath, { recursive: true });
            console.log(`📁 创建目录: ${path.relative(this.projectRoot, dirPath)}`);
        }
    }

    // 加载 manifest
    loadManifestLocalFile() {
        if (fs.existsSync(this.manifestPath)) {
            try {
                const data = fs.readFileSync(this.manifestPath, 'utf-8');
                return JSON.parse(data);
            } catch (error) {
                console.warn(`⚠️  无法读取 manifest.json: ${error.message}`);
                return {};
            }
        }
        return {};
    }

    recordTool(tool) {
        this.manifest[tool.dist] = { url: tool.url, timestamp: new Date().toISOString() };
        this.manifestDirty = true;
    }

    saveManifest() { // 先写临时文件，再 rename，避免写入一半导致文件损坏
        const tempManifestPath = this.manifestPath + '.tmp';
        fs.writeFileSync(tempManifestPath, JSON.stringify(this.manifest, null, 2), 'utf-8');
        fs.renameSync(tempManifestPath, this.manifestPath);
        console.log(`📝 更新 manifest.json`);
    }

    // 下载文件（带重试机制）
    async downloadFile(url, destPath, retries = 3) {
        for (let attempt = 1; attempt <= retries; attempt++) {
            const partial = destPath + '.' + require('node:crypto').randomUUID() + '.part';
            try {
                await this._downloadFileSingle(url, partial);
                const size = fs.statSync(partial).size;
                fs.renameSync(partial, destPath);
                console.log(`Downloaded ${path.basename(destPath)} (${this.formatBytes(size)})`);
                return; // 成功则退出
            } catch (error) {
                console.log(`\n⚠️  下载失败 (尝试 ${attempt}/${retries}): ${error.message}`);

                // 清理失败的文件
                fs.rmSync(partial, { force: true });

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
            throw new Error(`HTTP ${response.statusCode}: ${response.statusMessage}`);
        }
        // Wait for the file to close and propagate interrupted responses and disk errors to the retry loop.
        await pipeline(response, fs.createWriteStream(destPath, { flags: 'wx' }));
        if (!fs.statSync(destPath).size) throw new Error('Empty tool download: ' + path.basename(destPath));
    }

    // 解压文件
    async extractFile(zipPath, extractDir, requiredFile) {
        console.log(`📦 解压: ${path.basename(zipPath)}`);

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
            const staging = fs.mkdtempSync(path.join(root, '.extract-'));
            try {
                try {
                    extract(staging);
                    if (!containsToolFiles(staging, requiredFile)) {
                        throw new Error(requiredFile ? `Missing or empty ${requiredFile}` : 'Tool directory contains no nonempty files');
                    }
                } catch (error) {
                    const failure = `${name}: ${error.message}`;
                    failures.push(failure);
                    console.warn(`⚠️ 解压校验失败: ${failure}`);
                    continue;
                }

                const old = fs.lstatSync(target, { throwIfNoEntry: false });
                if (old) {
                    if (!old.isDirectory() || old.isSymbolicLink() || path.dirname(fs.realpathSync.native(target)) !== root) {
                        throw new Error(`Invalid existing tool directory: ${target}`);
                    }
                    fs.rmSync(target, { recursive: true, force: true });
                }
                fs.renameSync(staging, target);
                console.log(`✅ 解压完成 (${name}): ${path.basename(zipPath)}`);
                return;
            } finally {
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

    // 复制文件到目标目录
    async copyFile(sourcePath, targetDir) {
        console.log(`📋 复制: ${path.basename(sourcePath)}`);

        try {
            const fileName = path.basename(sourcePath);
            const targetPath = path.join(targetDir, fileName);
            const target = fs.lstatSync(targetDir, { throwIfNoEntry: false });
            if (target && !target.isDirectory()) throw new Error('Invalid tool directory: ' + targetDir);
            const existing = fs.lstatSync(targetPath, { throwIfNoEntry: false });
            if (existing && !existing.isFile()) throw new Error('Invalid tool file: ' + targetPath);
            if (!fs.statSync(sourcePath).size) throw new Error('Empty tool download: ' + fileName);

            // 确保目标目录存在
            this.ensureDir(targetDir);

            // 复制文件
            fs.copyFileSync(sourcePath, targetPath);
            console.log(`✅ 复制完成: ${fileName}`);
        } catch (error) {
            throw new Error(`复制失败: ${error.message}`);
        }
    }

    // 主处理函数
    async processTool(tool, index, total) {
        const progress = `[${index + 1}/${total}]`;
        console.log(`\n${progress} 处理: ${tool.dist}`);

        try {
            // 生成文件路径
            const fileName = path.basename(tool.url);
            const tempFilePath = path.join(this.tempDir, fileName);
            const targetDir = path.join(this.toolsDir, tool.dist);

            // 发布时以下载记录区分共用目录名的不同宿主版本。
            if (containsToolFiles(targetDir, tool.requiredFile)) {
                const existing = this.manifest[tool.dist];
                const requiresRecord = process.env.COCOS_RELEASE_TOOLS === 'true' && platformVariantToolDirs.has(tool.dist);
                if (existing?.url === tool.url || (!existing && !requiresRecord)) {
                    if (!existing) {
                        // 老用户首次升级：以当前 url 建立基线，不重新下载
                        this.recordTool(tool);
                    }
                    console.log(`⏭️  跳过 ${tool.dist} (未变化)`);
                    return { success: true, skipped: true };
                }
            }

            // 下载
            await this.downloadFile(tool.url, tempFilePath);

            // 判断是否需要解压
            if (this.isArchiveFile(tempFilePath)) {
                // 解压文件
                await this.extractFile(tempFilePath, targetDir, tool.requiredFile);
            } else {
                // 直接复制文件
                await this.copyFile(tempFilePath, targetDir);
                if (!containsToolFiles(targetDir, tool.requiredFile)) throw new Error('Missing or empty tool: ' + tool.dist);
            }

            // 清理临时文件
            fs.unlinkSync(tempFilePath);

            // macOS 下修复权限
            if (this.platform === 'darwin') {
                try {
                    execFileSync('chmod', ['-R', '+x', targetDir], { stdio: 'pipe' });
                    console.log(`🔑 已修复权限: ${tool.dist}`);
                } catch (err) {
                    console.warn(`⚠️ 权限修复失败: ${err.message}`);
                }
            }

            console.log(`✅ ${tool.dist} 处理完成`);
            this.recordTool(tool);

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

module.exports = { ToolDownloader, getToolsForPlatform, platformVariantToolDirs };
