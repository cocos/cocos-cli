interface ShaderFunction {
    name: string;
    beg: number;
    end: number;
    deps: number[];
}

/**
 * The parser emits disjoint, ordered function ranges. Scan ASCII words once,
 * matching the original JS word boundaries even inside macros and comments.
 * Replay by declaration index to preserve overloads, repeated calls and order.
 */
export function collectFunctionDependencies(code: string, functions: ShaderFunction[]): void {
    const references = new Map<string, number[]>();
    for (const fn of functions) {
        if (!references.has(fn.name)) references.set(fn.name, []);
    }
    const words = /\w+/g;
    let owner = 0;
    for (let match = words.exec(code); match; match = words.exec(code)) {
        while (owner < functions.length && match.index >= functions[owner].end) owner++;
        if (owner === functions.length) break;
        if (match.index > functions[owner].beg) references.get(match[0])?.push(owner);
    }
    for (let index = 0; index < functions.length; index++) {
        for (const caller of references.get(functions[index].name)!) {
            if (caller !== index) functions[caller].deps.push(index);
        }
    }
}
