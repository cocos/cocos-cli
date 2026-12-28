interface TraceDevice {
    gl?: object;
    extensions?: { ANGLE_instanced_arrays?: object };
}

interface CallStats {
    count: number;
    ms: number;
}

/** Trace only the current device, for a single synchronous tick. Never wrap the shared prototype. */
export function traceFrameGL(source: object | undefined) {
    const device = source as TraceDevice | undefined;
    const calls: Record<string, CallStats> = {};
    const unavailable: string[] = [];
    const restore: Array<() => void> = [];
    const result = { calls, unavailable };

    function instrument(target: object | undefined, name: string) {
        if (!target) {
            unavailable.push(name);
            return;
        }
        try {
            const original = Reflect.get(target, name);
            if (typeof original !== 'function') {
                unavailable.push(name);
                return;
            }
            const descriptor = Object.getOwnPropertyDescriptor(target, name);
            const stat = { count: 0, ms: 0 };
            function measured(this: unknown, ...args: unknown[]) {
                const start = performance.now();
                try {
                    return Reflect.apply(original, this, args);
                } finally {
                    stat.ms += performance.now() - start;
                    stat.count++;
                }
            }
            // Some GL bindings expose read-only methods. Leave them untouched if we cannot restore them.
            Object.defineProperty(target, name, descriptor && 'value' in descriptor
                ? { ...descriptor, value: measured }
                : { configurable: true, writable: true, enumerable: descriptor?.enumerable, value: measured });
            calls[name] = stat;
            restore.push(() => {
                if (Object.getOwnPropertyDescriptor(target, name)?.value !== measured) return;
                const restored = descriptor
                    ? Reflect.defineProperty(target, name, descriptor)
                    : Reflect.deleteProperty(target, name);
                if (!restored) unavailable.push(name + ':restore');
            });
        } catch {
            unavailable.push(name);
        }
    }

    for (const name of ['getUniformLocation', 'compileShader', 'linkProgram', 'getProgramParameter',
        'drawElements', 'drawArrays', 'drawElementsInstanced', 'drawArraysInstanced']) {
        instrument(device?.gl, name);
    }
    for (const name of ['drawElementsInstancedANGLE', 'drawArraysInstancedANGLE']) {
        instrument(device?.extensions?.ANGLE_instanced_arrays, name);
    }
    return {
        result,
        stop() {
            for (const reset of restore) reset();
        },
    };
}
