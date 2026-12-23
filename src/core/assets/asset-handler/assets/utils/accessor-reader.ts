import { isPerfSwitchEnabled } from '../../../../base/perf-switches';
import { tryCopyAccessorRowsWasm } from './wasm-row-pack';
import { tryWasmTightFloat32Copy } from '../../../../base/wasm-mesh-byte-ops';

export type AccessorComponentReader = (buffer: DataView, offset: number) => number;
export type AccessorComponentWriter = (buffer: DataView, offset: number, value: number) => void;

export function readAccessorComponents(
    inputBuffer: DataView,
    outputBuffer: DataView,
    inputStride: number,
    outputStride: number,
    count: number,
    componentCount: number,
    bytesPerElement: number,
    readComponent: AccessorComponentReader,
    writeComponent: AccessorComponentWriter,
    isFloat32 = false,
    useFastPath = isPerfSwitchEnabled('gltfAccessorFastpath'),
): void {
    if (useFastPath) {
        const elementBytes = componentCount * bytesPerElement;
        if (inputStride === elementBytes && outputStride === elementBytes && !isFloat32) {
            const byteLength = count * elementBytes;
            new Uint8Array(outputBuffer.buffer, outputBuffer.byteOffset, byteLength).set(
                new Uint8Array(inputBuffer.buffer, inputBuffer.byteOffset, byteLength),
            );
            return;
        }
        if (inputStride === elementBytes && outputStride === elementBytes && isFloat32 && count > 0
            && tryWasmTightFloat32Copy(inputBuffer, outputBuffer, count * elementBytes)) {
            return;
        }
        if (!isFloat32 && count > 0 && isPerfSwitchEnabled('accessorRowCopy') && inputBuffer.buffer !== outputBuffer.buffer && inputStride >= elementBytes && outputStride >= elementBytes) {
            if (tryCopyAccessorRowsWasm(inputBuffer, outputBuffer, inputStride, outputStride, count, elementBytes)) {
                return;
            }
            const inputBytes = new Uint8Array(inputBuffer.buffer);
            const outputBytes = new Uint8Array(outputBuffer.buffer);
            const inputStart = inputBuffer.byteOffset;
            const outputStart = outputBuffer.byteOffset;
            for (let iAttribute = 0; iAttribute < count; ++iAttribute) {
                const srcOffset = inputStart + iAttribute * inputStride;
                outputBytes.set(inputBytes.subarray(srcOffset, srcOffset + elementBytes), outputStart + iAttribute * outputStride);
            }
            return;
        }
        for (let iAttribute = 0; iAttribute < count; ++iAttribute) {
            const inBase = inputStride * iAttribute;
            const outBase = outputStride * iAttribute;
            for (let iComponent = 0; iComponent < componentCount; ++iComponent) {
                const componentBytesOffset = bytesPerElement * iComponent;
                const value = readComponent(inputBuffer, inBase + componentBytesOffset);
                writeComponent(outputBuffer, outBase + componentBytesOffset, value);
            }
        }
        return;
    }

    for (let iAttribute = 0; iAttribute < count; ++iAttribute) {
        const i = new DataView(inputBuffer.buffer, inputBuffer.byteOffset + inputStride * iAttribute);
        const o = new DataView(outputBuffer.buffer, outputBuffer.byteOffset + outputStride * iAttribute);
        for (let iComponent = 0; iComponent < componentCount; ++iComponent) {
            const componentBytesOffset = bytesPerElement * iComponent;
            const value = readComponent(i, componentBytesOffset);
            writeComponent(o, componentBytesOffset, value);
        }
    }
}
