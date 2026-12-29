import { meshWriteBuffer } from '../asset-handler/assets/utils/model-layout';

it('borrows only a complete owned byte range for an opted-in worker write', () => {
    const bytes = new Uint8Array([4, 3, 2, 1]);
    const direct = meshWriteBuffer(bytes, true);
    expect(direct.buffer).toBe(bytes.buffer);
    expect([...direct]).toEqual([...bytes]);
    const copy = meshWriteBuffer(bytes, false);
    const slice = meshWriteBuffer(bytes.subarray(1, 3), true);
    bytes.fill(0);
    expect([...copy]).toEqual([4, 3, 2, 1]);
    expect([...slice]).toEqual([3, 2]);
});

it('never lends shared storage to the file writer', () => {
    const source = new Uint8Array(new SharedArrayBuffer(16));
    expect(meshWriteBuffer(source, true).buffer).not.toBe(source.buffer);
});
