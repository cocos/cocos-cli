/**
 * 按内置模板新建场景资源之后的通知。
 * 场景包加载后在这里登记，记下新场景第一次打开用 2D 还是 3D 视角；
 * 没有加载场景包时没人登记，新场景按默认视角打开。
 */
export type SceneTemplateListener = (uuid: string, template: string) => Promise<void> | void;

const listeners = new Set<SceneTemplateListener>();

/** 登记监听，返回取消登记的函数 */
export function onSceneCreatedFromTemplate(listener: SceneTemplateListener): () => void {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
}

/** 依次通知并等待每个监听；监听抛出的错误交给调用方 */
export async function notifySceneCreatedFromTemplate(uuid: string, template: string): Promise<void> {
    for (const listener of [...listeners]) {
        await listener(uuid, template);
    }
}
