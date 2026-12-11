import type { IBuildTask } from '../../@types/protected';

/**
 * 生成 settings 要跑的两组任务，名字相对 ./tasks 目录。
 * 预览只跑这两组；构建在 task-config.ts 里引用同一份名单，再加上产出文件的任务。
 */
export const settingsTaskNames = {
    dataTasks: [
        'data-task/asset',
        'data-task/script',
    ],
    settingTasks: [
        'setting-task/asset',
        'setting-task/script',
        'setting-task/options',
    ],
};

export function loadSettingsTasks(group: keyof typeof settingsTaskNames): IBuildTask[] {
    return settingsTaskNames[group].map((name) => require(`./tasks/${name}`));
}
