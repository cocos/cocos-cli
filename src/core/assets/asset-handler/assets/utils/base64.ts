// https://stackoverflow.com/questions/12710001/how-to-convert-uint8-array-to-base64-encoded-string

export function decodeBase64ToArrayBuffer(base64: string): ArrayBuffer {
    // Node.js（CLI / 项目后端进程）：原生 Buffer 解码比 atob + 逐字符回调快约两个数量级。
    if (typeof Buffer !== 'undefined') {
        const buffer = Buffer.from(base64, 'base64');
        if (buffer.byteOffset === 0 && buffer.byteLength === buffer.buffer.byteLength) {
            return buffer.buffer as ArrayBuffer;
        }
        return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength) as ArrayBuffer;
    }
    // 浏览器回退：避免 Uint8Array.from 的逐元素回调开销。
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
    }
    return bytes.buffer;
}

export function encodeArrayBufferToBase64(bytes: Uint8Array) {
    // @ts-ignore TS2345
    return btoa(String.fromCharCode.apply(null, bytes));
}
