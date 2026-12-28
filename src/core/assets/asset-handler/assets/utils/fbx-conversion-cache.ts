import { closeSync, lstatSync, openSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';
import { importCache } from '../../../distributed/import-cas';

const files = ['out.gltf', 'out.bin', 'log.json'] as const;
const geometryFields = new Set(['asset', 'extras', 'scenes', 'nodes', 'meshes', 'materials', 'accessors', 'bufferViews', 'buffers']);

interface Options {
    source: string;
    outputDir: string;
    preferLocalTimeSpan: boolean;
    unitConversion: 'geometry-level';
    animationBakeRate: number;
    matchMeshNames: boolean;
}

type Fields = Record<string, unknown>;

function fields(value: unknown, keys: string): value is Fields {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const allowed = keys.split(' ');
    return Object.keys(value).every(key => allowed.includes(key));
}

function list(value: unknown, validate: (item: unknown) => boolean): boolean {
    return Array.isArray(value) && value.length > 0 && value.every(validate);
}

function numbers(value: unknown): boolean {
    return value === undefined || list(value, Number.isFinite);
}

function index(value: unknown, length: number): boolean {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value < length;
}

// Wave 97 WASM emits accessor labels such as "rig:arm/rotation/Input".
// Only accept these exact labels for a known node. No path substitutions:
// JSON is inspected for eligibility and the original bytes (including -0) are retained.
function animationOnly(doc: Fields, binSize: number): boolean {
    if (!fields(doc, 'accessors animations asset bufferViews buffers extras nodes scenes')
        || !fields(doc.asset, 'generator version copyright') || doc.asset.generator !== 'FBX-glTF-conv'
        || doc.asset.version !== '2.0' || doc.asset.copyright !== 'Copyright (c) 2018-2020 Chukong Technologies Inc.'
        || !fields(doc.extras, 'FBX-glTF-conv') || !fields(doc.extras['FBX-glTF-conv'], 'animationFrameRate')
        || !Number.isFinite(doc.extras['FBX-glTF-conv'].animationFrameRate)
        || !Array.isArray(doc.buffers) || doc.buffers.length !== 1
        || !fields(doc.buffers[0], 'byteLength uri') || doc.buffers[0].uri !== 'out.bin'
        || doc.buffers[0].byteLength !== binSize) return false;
    const { nodes, accessors, bufferViews } = doc;
    if (!Array.isArray(nodes) || !nodes.length || !Array.isArray(accessors) || !accessors.length
        || !Array.isArray(bufferViews) || !bufferViews.length) return false;
    const names = new Set<string>();
    const nodeIndex = (value: unknown) => index(value, nodes.length);
    for (const node of nodes) {
        if (!fields(node, 'children extras name rotation scale translation') || typeof node.name !== 'string'
            || !/^\w+(?::\w+)?$/.test(node.name) || !numbers(node.rotation) || !numbers(node.scale)
            || !numbers(node.translation) || (node.children !== undefined && !list(node.children, nodeIndex))) return false;
        names.add(node.name);
        if (node.extras !== undefined) {
            if (!fields(node.extras, 'FBX-glTF-conv')) return false;
            const info = node.extras['FBX-glTF-conv'];
            if (!fields(info, 'skeleton') || !fields(info.skeleton, 'skeletonType')
                || (info.skeleton.skeletonType !== 'Root' && info.skeleton.skeletonType !== 'LimbNode')) return false;
        }
    }
    if (!list(doc.scenes, scene => fields(scene, 'nodes') && list(scene.nodes, nodeIndex))) return false;
    for (const view of bufferViews) {
        if (!fields(view, 'buffer byteLength byteOffset') || view.buffer !== 0) return false;
        const offset = view.byteOffset ?? 0;
        if (typeof offset !== 'number' || !index(offset, binSize) || typeof view.byteLength !== 'number'
            || !Number.isSafeInteger(view.byteLength) || view.byteLength <= 0 || offset + view.byteLength > binSize) return false;
    }
    for (const item of accessors) {
        if (!fields(item, 'bufferView componentType count max min name type') || item.componentType !== 5126
            || !index(item.bufferView, bufferViews.length) || typeof item.count !== 'number' || item.count <= 0
            || !Number.isSafeInteger(item.count) || !numbers(item.min) || !numbers(item.max)
            || (item.type !== 'VEC3' && item.type !== 'VEC4' && item.type !== 'SCALAR')
            || typeof item.name !== 'string') return false;
        const label = /^(\w+(?::\w+)?)\/(translation|rotation|scale)\/(Input|Output)$/.exec(item.name);
        if (!label || !names.has(label[1])) return false;
    }
    return list(doc.animations, animation => {
        if (!fields(animation, 'channels name samplers') || animation.name !== 'Take 001') return false;
        const { samplers } = animation;
        return Array.isArray(samplers) && list(samplers, sample => fields(sample, 'input output')
            && index(sample.input, accessors.length) && index(sample.output, accessors.length))
            && list(animation.channels, channel => fields(channel, 'sampler target')
                && index(channel.sampler, samplers.length) && fields(channel.target, 'node path')
                && nodeIndex(channel.target.node) && (channel.target.path === 'translation'
                    || channel.target.path === 'rotation' || channel.target.path === 'scale'));
    });
}

// The pinned wrapper only resolves neighbouring files for images. Never cache
// media, skins, URI extensions, path-bearing extras or sidecars.
function independent([gltf, bin, log]: Buffer[]): boolean {
    if (!bin.length || log.toString() !== '[]') return false;
    const parsed = JSON.parse(gltf.toString());
    if (parsed.animations !== undefined) return animationOnly(parsed, bin.length);
    const doc = JSON.parse(gltf.toString(), (key, value: unknown) => {
        if (key === 'extensions' || /^(?:relative)?filename$/i.test(key)
            || (key === 'uri' && value !== 'out.bin')
            || (typeof value === 'string' && /[\\/]|^[a-z]+:/i.test(value))) {
            throw new Error('Non-portable FBX output');
        }
        return value;
    });
    return Object.keys(doc).every(key => geometryFields.has(key))
        && doc.asset?.generator === 'FBX-glTF-conv' && doc.asset.version === '2.0'
        && Array.isArray(doc.meshes) && doc.meshes.length > 0
        && Array.isArray(doc.buffers) && doc.buffers.length === 1
        && doc.buffers[0].uri === 'out.bin' && doc.buffers[0].byteLength === bin.length;
}

/** Called only after resolveWasmConverter verifies the wrapper and WASM binary. */
export function fbxConversionCache(entry: string | null, options: Options) {
    if (!entry || !process.env.COCOS_PERF_CAS_DIR || process.env.COCOS_PERF_CAS_FBX !== '1') return;
    const { source, outputDir, ...settings } = options;
    if (!Number.isFinite(settings.animationBakeRate) || extname(source).toLowerCase() !== '.fbx') return;
    try {
        if (!lstatSync(outputDir).isDirectory() || readdirSync(outputDir).length) return;
        const inputs = [source, entry, join(dirname(entry), 'dist', 'fbx-gltf-conv-wasm.wasm')];
        const lookup = () => importCache('fbx', inputs, [2, basename(source), settings], files.length);
        const cache = lookup();
        if (!cache) return;
        const paths = files.map(name => join(outputDir, name));
        return {
            restore(): boolean {
                const created: string[] = [];
                try {
                    const data = cache.read();
                    if (!data || !independent(data)) return false;
                    for (const [index, path] of paths.entries()) {
                        const fd = openSync(path, 'wx');
                        created.push(path);
                        try {
                            writeFileSync(fd, data[index]);
                        } finally {
                            closeSync(fd);
                        }
                    }
                    return true;
                } catch {
                    // Never delete a pre-existing output. The owning converter
                    // runs normally after a failed or partial restore.
                    for (const path of created) {
                        try { unlinkSync(path); } catch { /* normal converter rewrites its own files */ }
                    }
                    return false;
                }
            },
            publish(): void {
                try {
                    if (readdirSync(outputDir).length !== files.length) return;
                    let total = 0;
                    for (const path of paths) {
                        const stat = lstatSync(path);
                        total += stat.size;
                        if (!stat.isFile() || !stat.size || total > 32 * 1024 * 1024) return;
                    }
                    const data = paths.map(path => readFileSync(path));
                    if (independent(data) && cache.id === lookup()?.id) cache.publish(data);
                } catch {
                    // Conversion already succeeded. Caching must not force native fallback.
                }
            },
        };
    } catch {
        return;
    }
}
