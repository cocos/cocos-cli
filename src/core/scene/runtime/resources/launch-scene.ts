/**
 * PinK「在编辑器里运行」请求预览设置时传的场景参数。
 * 这时 boot 运行的是编辑器发来的实时场景快照（可能还没保存过），不从资源库加载启动场景。
 */
export const CURRENT_SCENE_SNAPSHOT = '__current__';

/**
 * 预览 boot 要不要一个已保存的启动场景。
 * 场景编辑器不走预览 boot；快照预览运行的是快照本身。这两种情况工程里没有任何已保存场景也能启动。
 */
export function needsSavedLaunchScene(requestedScene: string, sceneEditor: boolean): boolean {
    return !sceneEditor && requestedScene !== CURRENT_SCENE_SNAPSHOT;
}
