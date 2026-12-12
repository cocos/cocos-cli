/**
 * 按内置模板新建场景资源之后的通知。
 * 场景包加载后在这里登记，记下新场景第一次打开用 2D 还是 3D 视角。
 * 若建场景时场景包还没加载，事件先入队；有监听后再 flush，避免丢初始视角。
 * 依赖方向：scene 订 assets，asset-pipeline 不 import scene。
 */
export type SceneTemplateListener = (uuid: string, template: string) => Promise<void> | void;

const listeners = new Set<SceneTemplateListener>();
const pending: { uuid: string; template: string }[] = [];
let flushChain: Promise<void> = Promise.resolve();

/** 登记监听，返回取消登记的函数；登记后会安排回放积压通知 */
export function onSceneCreatedFromTemplate(listener: SceneTemplateListener): () => void {
    listeners.add(listener);
    scheduleFlush();
    return () => { listeners.delete(listener); };
}

/** 依次通知并等待每个监听；无人监听时入队；监听抛出的错误交给调用方 */
export async function notifySceneCreatedFromTemplate(uuid: string, template: string): Promise<void> {
    if (listeners.size === 0) {
        pending.push({ uuid, template });
        return;
    }
    for (const listener of [...listeners]) {
        await listener(uuid, template);
    }
}

/** 把尚无监听时积下的通知交给当前监听；供场景包加载后与测试等待 */
export async function flushPendingSceneTemplateNotifications(): Promise<void> {
    const queued = pending.splice(0);
    if (!queued.length || listeners.size === 0) {
        return;
    }
    for (const item of queued) {
        for (const listener of [...listeners]) {
            await listener(item.uuid, item.template);
        }
    }
}

/** 等到登记触发的回放结束（含链式多次登记） */
export function whenSceneTemplateNotificationsSettled(): Promise<void> {
    return flushChain;
}

function scheduleFlush(): void {
    flushChain = flushChain
        .then(() => flushPendingSceneTemplateNotifications())
        .catch(() => undefined);
}
