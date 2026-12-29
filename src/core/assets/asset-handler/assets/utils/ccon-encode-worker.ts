import { parentPort } from 'worker_threads';
import { notepackEncode } from './notepack-encode-core';

// 与引擎 ccon.js 中常量保持一致
const CCON_MAGIC = 0x4E4F4343;
const CCON_VERSION = 2;
const CHUNK_ALIGN_AS = 8;

// 逐行复刻引擎 ccon.js BufferBuilder（cconb 拼装逻辑）
class CconBufferBuilder {
    private _viewOrPaddings: Array<DataView | Uint8Array | number> = [];
    private _length = 0;

    get byteLength(): number {
        return this._length;
    }

    alignAs(align: number): number {
        if (align !== 0) {
            const remainder = this._length % align;
            if (remainder !== 0) {
                const padding = align - remainder;
                this._viewOrPaddings.push(padding);
                this._length += padding;
                return padding;
            }
        }
        return 0;
    }

    append(view: DataView | Uint8Array): number {
        const result = this._length;
        this._viewOrPaddings.push(view);
        this._length += view.byteLength;
        return result;
    }

    get(): Uint8Array {
        const result = new Uint8Array(this._length);
        let counter = 0;
        this._viewOrPaddings.forEach(viewOrPadding => {
            if (typeof viewOrPadding === 'number') {
                counter += viewOrPadding;
            } else {
                result.set(new Uint8Array(viewOrPadding.buffer, viewOrPadding.byteOffset, viewOrPadding.byteLength), counter);
                counter += viewOrPadding.byteLength;
            }
        });
        return result;
    }
}

function uint32Bytes(value: number): DataView {
    const bytes = new ArrayBuffer(4);
    const view = new DataView(bytes);
    view.setUint32(0, value, true);
    return view;
}

/** 与引擎 encodeCCONBinary 等价的纯函数实现（输入为纯数据 document 与 chunk 视图列表）。 */
export function encodeCCONBinaryParts(document: unknown, chunks: Uint8Array[]): Uint8Array {
    const jsonBytes = new Uint8Array(notepackEncode(document));
    const ccobBuilder = new CconBufferBuilder();
    const header = new ArrayBuffer(12);
    const headerView = new DataView(header);
    headerView.setUint32(0, CCON_MAGIC, true);
    headerView.setUint32(4, CCON_VERSION, true);

    ccobBuilder.append(headerView);
    ccobBuilder.append(uint32Bytes(jsonBytes.byteLength));
    ccobBuilder.append(jsonBytes);
    chunks.forEach(chunk => {
        ccobBuilder.alignAs(CHUNK_ALIGN_AS);
        ccobBuilder.append(uint32Bytes(chunk.byteLength));
        ccobBuilder.append(chunk);
    });
    headerView.setUint32(8, ccobBuilder.byteLength, true);
    return ccobBuilder.get();
}

export interface CconEncodeWorkerRequest {
    id: number;
    document: unknown;
    chunks: Uint8Array[];
}

if (parentPort) {
    parentPort.on('message', (msg: CconEncodeWorkerRequest) => {
        const port = parentPort;
        if (!port) return;
        const id = msg && typeof msg.id === 'number' ? msg.id : -1;
        try {
            if (!msg || !Array.isArray(msg.chunks)) {
                throw new Error('invalid CCON worker payload: chunks must be an array');
            }
            const out = encodeCCONBinaryParts(msg.document, msg.chunks);
            const ab = out.buffer as ArrayBuffer;
            port.postMessage({ id, buffer: ab }, [ab]);
        } catch (err) {
            console.error(`[ccon-encode-worker] job ${id} failed:`, err);
            port.postMessage({ id, error: err instanceof Error ? err.message : String(err) });
        }
    });
}
