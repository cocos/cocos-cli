import { allocateModelLayout, supportsModelLayout } from '../asset-handler/assets/utils/model-layout';

describe('single-primitive model storage', () => {
    it('matches the aligned BufferBlob layout and keeps indices independent', () => {
        for (const indices of [new Uint8Array([2, 1, 0]), new Uint16Array([3, 2, 1]), new Uint32Array([5, 4, 3])]) {
            for (const length of [0, 1, 2, 3, 4, 33, 128]) {
                const src = indices.slice();
                const result = new Uint8Array(allocateModelLayout(length, src));
                result.fill(42, 0, length);
                src.fill(0);
                const padding = (indices.BYTES_PER_ELEMENT - length % indices.BYTES_PER_ELEMENT) % indices.BYTES_PER_ELEMENT;
                const expected = new Uint8Array(length + padding + indices.byteLength);
                expected.fill(42, 0, length);
                expected.set(new Uint8Array(indices.buffer), length + padding);
                expect(result).toEqual(expected);
            }
        }
        expect(allocateModelLayout(133).byteLength).toBe(133);
    });

    it('leaves skinning, custom attributes and partial index views to the generic path', () => {
        const attrs = { POSITION: 0, NORMAL: 1, TANGENT: 2, COLOR_0: 3, TEXCOORD_1: 4 };
        expect(supportsModelLayout(attrs)).toBe(true);
        expect(supportsModelLayout(attrs, new Uint16Array(3))).toBe(true);
        expect(supportsModelLayout(attrs, new Uint16Array(3).subarray(1))).toBe(false);
        for (const name of ['JOINTS_0', 'WEIGHTS_1', '_EXTRA', 'COLOR']) {
            expect(supportsModelLayout({ ...attrs, [name]: 5 })).toBe(false);
        }
    });
});
