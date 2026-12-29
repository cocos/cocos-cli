import { AnimationClip } from 'cc';
import { CCON, encodeCCONBinary } from 'cc/editor/serialization';
import { isPerfSwitchEnabled } from '../../../../base/perf-switches';
import { encodeCconBinaryInWorkers } from './ccon-encode-worker-pool';

/**
 * 将对象序列化为存储在库文件夹中应有的格式。
 * @param value
 */
export function serializeForLibrary(value: unknown): {
    extension: '.json';
    data: string;
} | {
    extension: '.bin';
    data: Uint8Array;
} {
    const serializeCompiled = false;
    const serializeOptions = buildLibrarySerializeOptions(value);
    const data = (serializeCompiled ? EditorExtends.serializeCompiled : EditorExtends.serialize)(value, serializeOptions);
    if (data instanceof CCON) {
        const cconb = encodeCCONBinary(data);
        return {
            data: cconb,
            extension: '.bin',
        };
    } else {
        return {
            data,
            extension: '.json',
        };
    }
}

/**
 * 异步版本的 serializeForLibrary：主线程序列化方式与序列化参数与 serializeForLibrary 完全一致；
 * CCON 的二进制拼接（notepack + header/chunks）在开关开启时交给轻量 worker 线程池并发计算，
 * 结果与原引擎 encodeCCONBinary 逐字节一致；worker 异常/超时/不可克隆数据一律 console.warn 后回退本地 encodeCCONBinary。
 */
export async function serializeForLibraryAsync(value: unknown): Promise<{
    extension: '.json';
    data: string;
} | {
    extension: '.bin';
    data: Uint8Array;
}> {
    const serializeOptions = buildLibrarySerializeOptions(value);
    const data = EditorExtends.serialize(value, serializeOptions);
    if (data instanceof CCON) {
        if (isPerfSwitchEnabled('cconEncodeWorkers')) {
            try {
                const bin = await encodeCconBinaryInWorkers({ document: data.document, chunks: data.chunks });
                return { data: bin, extension: '.bin' };
            } catch (err) {
                console.warn(`[serialize-library] worker CCON encode failed, falling back to local encodeCCONBinary: ${(err as Error)?.message || err}`);
            }
        }
        const cconb = encodeCCONBinary(data);
        return {
            data: cconb,
            extension: '.bin',
        };
    }
    return {
        data: data as string,
        extension: '.json',
    };
}

function buildLibrarySerializeOptions(value: unknown): Record<string, unknown> {
    const serializeOptions: Record<string, unknown> & {
        useCCON?: boolean;
        _exporting?: boolean;
        dontStripDefault?: boolean;
    } = {};
    switch (true) {
        default:
            break;
        case isDirectInstanceOf(value, AnimationClip):
            serializeOptions._exporting = false;
            serializeOptions.dontStripDefault = false;
            serializeOptions.useCCON = true;
            break;
    }
    return serializeOptions;
}

function isDirectInstanceOf<T extends new(...args: any) => any>(value: unknown, type: T): value is InstanceType<T> {
    return (value && Object.getPrototypeOf(value) === type.prototype) as boolean;
}
