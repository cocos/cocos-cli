import { JsonObject } from '../common';
import { DecodeDiagnostic, DecodeOptions, tsceneToSceneJson } from '../decode';
import { children, PrefabExpander, PrefabLoader, toLive } from '../prefab-tree';

export const UUID_A = 'aaaaaaaa-0000-4000-8000-000000000001';
export const UUID_B = 'bbbbbbbb-0000-4000-8000-000000000002';
export const UUID_SCENE = 'cccccccc-0000-4000-8000-000000000003';
export const UUID_GEM = 'dddddddd-0000-4000-8000-000000000004';
export const UUID_SWORD = 'eeeeeeee-0000-4000-8000-000000000005';

export const PATH_TO_UUID: Record<string, string> = {
    'db://assets/A.tprefab': UUID_A,
    'db://assets/B.tprefab': UUID_B,
    'db://assets/Gem.tprefab': UUID_GEM,
    'db://assets/Sword.tprefab': UUID_SWORD,
};

export function makeLoader(store: Record<string, JsonObject[]>): PrefabLoader {
    const loader = ((key: string) => store[PATH_TO_UUID[key] ?? key]) as PrefabLoader;
    loader.identify = (key: string) => PATH_TO_UUID[key] ?? (store[key] ? key : undefined);
    return loader;
}

export function compilePrefab(
    text: string,
    uuid: string,
    assetName: string,
    store?: Record<string, JsonObject[]>,
    extra: Partial<DecodeOptions> = {},
): JsonObject[] {
    const res = tsceneToSceneJson(text, {
        kind: 'prefab',
        sceneUuid: uuid,
        assetName,
        ...(store ? { prefabLoader: makeLoader(store) } : {}),
        ...extra,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error(res.diagnostics.map(d => d.message).join('\n'));
    return res.objects;
}

export function decodeScene(
    text: string,
    store: Record<string, JsonObject[]>,
    extra: Partial<DecodeOptions> = {},
) {
    return tsceneToSceneJson(text, {
        kind: 'scene',
        sceneUuid: UUID_SCENE,
        assetName: 'MainScene',
        prefabLoader: makeLoader(store),
        ...extra,
    });
}

export function expandRoot(objects: JsonObject[], rootIndex: number, store: Record<string, JsonObject[]>) {
    const live = toLive(objects);
    const expander = new PrefabExpander(makeLoader(store));
    expander.expandDocument(live[rootIndex]);
    return live[rootIndex];
}

export function findNode(root: any, path: string[]): any {
    let cur = root;
    for (const name of path) {
        cur = children(cur).find(c => c._name === name);
        if (!cur) return undefined;
    }
    return cur;
}

export function applyTextFixes(text: string, diagnostics: DecodeDiagnostic[]): string {
    const edits = diagnostics.flatMap(d => d.fix ?? []).sort((a, b) => b.start - a.start);
    let out = text;
    for (const edit of edits) {
        out = out.slice(0, edit.start) + edit.text + out.slice(edit.end);
    }
    return out;
}
