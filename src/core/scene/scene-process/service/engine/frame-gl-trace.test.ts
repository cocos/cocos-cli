import { traceFrameGL } from './frame-gl-trace';

describe('frame GL trace', () => {
    it('preserves receiver, result, exceptions and original method descriptors', () => {
        class Context {
            readonly location = {};
            getUniformLocation() { return this.location; }
        }
        const gl = new Context();
        const untouched = new Context();
        const angle = { drawElementsInstancedANGLE() { throw new Error('draw failed'); } };
        const descriptor = Object.getOwnPropertyDescriptor(angle, 'drawElementsInstancedANGLE');
        const trace = traceFrameGL({ gl, extensions: { ANGLE_instanced_arrays: angle } });
        try {
            expect(gl.getUniformLocation()).toBe(gl.location);
            expect(untouched.getUniformLocation).toBe(Context.prototype.getUniformLocation);
            expect(() => angle.drawElementsInstancedANGLE()).toThrow('draw failed');
        } finally {
            trace.stop();
        }
        expect(Object.hasOwn(gl, 'getUniformLocation')).toBe(false);
        expect(Object.getOwnPropertyDescriptor(angle, 'drawElementsInstancedANGLE')).toEqual(descriptor);
        expect(trace.result.calls.getUniformLocation.count).toBe(1);
        expect(trace.result.calls.drawElementsInstancedANGLE.count).toBe(1);
        expect(trace.result.calls.drawElementsInstancedANGLE.ms).toBeGreaterThanOrEqual(0);
    });

    it('reports unsupported or frozen methods without preventing a draw', () => {
        const gl = Object.freeze({ drawArrays: () => 7 });
        const trace = traceFrameGL({ gl });
        expect(gl.drawArrays()).toBe(7);
        trace.stop();
        expect(trace.result.unavailable).toContain('drawArrays');
        expect(trace.result.calls).toEqual({});
        expect(() => traceFrameGL(undefined).stop()).not.toThrow();
    });
});
