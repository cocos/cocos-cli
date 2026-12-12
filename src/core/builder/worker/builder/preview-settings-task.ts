'use strict';

import { BuildTaskCore } from './task-core';
import { loadSettingsTasks, settingsTaskNames } from './settings-task-list';

// 预览只跑 settingsTaskNames 里的任务分组，进度按分组数平分
const TASK_WEIGHT = 1 / Object.keys(settingsTaskNames).length;

/**
 * 生成预览 settings 的任务：只查询资源、整理分包和 settings，不产出文件，也不执行构建钩子。
 * 传入的参数必须带 preview: true。
 */
export class PreviewSettingsTask extends BuildTaskCore {
    /**
     * 获取预览 settings 信息
     */
    public async getPreviewSettings() {
        try {
            await this.init();
            this.result.settings.engine.engineModules = this.options.includeModules;
            await this.initBundleManager();
            // 开始执行预制任务
            await this.runBuildTask(loadSettingsTasks('dataTasks'), TASK_WEIGHT);
            await this.runBuildTask(loadSettingsTasks('settingTasks'), TASK_WEIGHT);
            return this.result.settings;
        } finally {
            this.stopProgressHeartbeat();
        }
    }

    async run() {
        await this.getPreviewSettings();
        return !this.error;
    }

    async handleHook(): Promise<void> {
        // runPluginTask 在 preview 参数下直接返回，走到这里说明参数没有带 preview
        throw new Error('PreviewSettingsTask does not run build hooks; create it with preview options.');
    }
}
