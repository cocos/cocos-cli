/** One allocation for a single vertex block and its optional aligned index block. */
export function allocateModelLayout(vertexBytes: number, indices?: ArrayBufferView & { BYTES_PER_ELEMENT: number }) {
    const alignment = indices?.BYTES_PER_ELEMENT ?? 1;
    const indexOffset = Math.ceil(vertexBytes / alignment) * alignment;
    const buffer = new ArrayBuffer(indexOffset + (indices?.byteLength ?? 0));
    if (indices) {
        new Uint8Array(buffer, indexOffset).set(new Uint8Array(indices.buffer, indices.byteOffset, indices.byteLength));
    }
    return buffer;
}

/** Reject unsupported layouts before changing storage. Keep the old backing-buffer semantics for subviews. */
export function supportsModelLayout(attributes: Record<string, unknown>, indices?: ArrayBufferView) {
    if (indices && (indices.byteOffset !== 0 || indices.byteLength !== indices.buffer.byteLength)) return false;
    return Object.keys(attributes).every(name => /^(POSITION|NORMAL|TANGENT|TEXCOORD_\d+|COLOR_\d+)$/.test(name));
}

/** An owned final byte array may be borrowed for the duration of one awaited local write. */
export function meshWriteBuffer(data: Uint8Array, borrow: boolean): Buffer {
    if (borrow && data.buffer instanceof ArrayBuffer && data.byteOffset === 0 && data.byteLength === data.buffer.byteLength) {
        return Buffer.from(data.buffer, 0, data.byteLength);
    }
    return Buffer.from(data);
}
