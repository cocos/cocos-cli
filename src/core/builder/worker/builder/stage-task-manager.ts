import { join } from 'path';
import { outputJSON } from 'fs-extra';
import { workerManager } from '../worker-pools/sub-process-manager';
import { BuildTaskBase } from './manager/task-base';
import { newConsole } from '../../../base/console';
import { IBuildOptionBase } from '../../@types';
import { IBuildHooksInfo, IBuildStageTask, IBuildStageItem } from '../../@types/protected';
import { BuildGlobalInfo } from '../../share/global';
import { isSinglePlatformUpload } from '../../share/upload-options';
import { pluginManager } from '../../manager/plugin';

export interface IBuildStageConfig extends IBuildStageItem {
    root: string;
    hooksInfo: IBuildHooksInfo;
    buildTaskOptions: IBuildOptionBase;
    progressHeartbeat?: boolean;
}

export class BuildStageTask extends BuildTaskBase implements IBuildStageTask {
    // 从构建包缓存文件内获取到的构建选项信息
    options: IBuildOptionBase;
    hooksInfo: IBuildHooksInfo;
    private root: string;
    private hook: string;
    hookMap: Record<string, string>;

    constructor(id: string, config: IBuildStageConfig) {
        super(id, config.name);
        this.hooksInfo = config.hooksInfo;
        this.root = config.root;
        this.options = config.buildTaskOptions;
        this.hook = config.hook;
        this.progressHeartbeatEnabled = config.progressHeartbeat !== false;
        // 首字母转为大写后走前后钩子函数流程
        const name = config.name[0].toUpperCase() + config.name.slice(1, config.name.length);
        this.hookMap = {
            [`onBefore${name}`]: `onBefore${name}`,
            [this.name]: this.name,
            [`onAfter${name}`]: `onAfter${name}`,
        };
        this.buildExitRes.dest = config.root;
    }

    public async run() {
        if (!this.isStageSupported()) { return true; }
        return this.withHookLifecycle(() => this.runTask());
    }

    private async runTask() {
        const restoreLogSink = newConsole.createLogSinkRestorer();
        try {
            const trickTimeLabel = `// ---- builder:run-build-stage-${this.name} ----`;
            console.debug(trickTimeLabel);
            // 为了保障构建 + 编译或者单独编译的情况都有统计到，直接加在此处
            newConsole.trackTimeStart(trickTimeLabel);
            this.updateProcess('init options success', 0.1);

            try {
                for (const taskName of Object.keys(this.hookMap)) {
                    await this.runPluginTask(taskName);
                    // Optional hooks are skipped silently. Require confirmation before onAfterUpload.
                    if (taskName === 'upload' && isSinglePlatformUpload(this.options.platform) && !this.error) {
                        const result = this.buildExitRes.custom.upload;
                        if (result?.platform !== this.options.platform || result.success === false) {
                            throw new Error(`The ${this.options.platform} upload hook did not confirm a successful upload.`);
                        }
                    }
                }
            } catch (error) {
                this.error = error as Error;
            }
            await newConsole.trackTimeEnd(trickTimeLabel, { output: true });
            if (this.error) {
                throw this.error;
            }
            return true;
        } finally {
            this.stopProgressHeartbeat();
            restoreLogSink();
        }
    }

    private isStageSupported() {
        const platform = String(this.options?.platform || '');
        const stageConfig = platform ? pluginManager.getBuildStageWithHookTasks(platform, this.hook) : null;
        if (stageConfig) {
            return true;
        }
        this.buildExitRes.custom = {
            ...this.buildExitRes.custom,
            skipped: true,
        };
        console.log(`[task:${this.hook}:${platform}]: skipped`);
        return false;
    }

    public break(reason: string) {
        workerManager.killRunningChilds();
        super.break(reason);
    }

    async handleHook(func: Function, internal: boolean) {
        try {
            if (internal) {
                await func.call(this, this.root, this.options);
            } else {
                await func(this.root, this.options);
            }
        } catch (error) {
            // The task runner logs hook errors before the caller can redact SDK diagnostics.
            if (this.hook === 'upload' && this.options.platform === 'bytedance-mini-game') {
                const login = this.options.packages?.['bytedance-mini-game'];
                let message = error instanceof Error ? error.message : String(error);
                for (const secret of [login?.email, login?.password]) {
                    if (secret) {
                        message = message.split(secret).join('[redacted]');
                    }
                }
                throw new Error(message);
            }
            throw error;
        }
    }

    async saveOptions() {
        await outputJSON(join(this.root, BuildGlobalInfo.buildOptionsFileName), this.options);
    }
}
