import { collectFunctionDependencies } from '../effect-compiler/function-dependencies';

function compareWithOriginal(names: string[], bodies: string[]) {
    let code = '/* outside */\n';
    const ranges = names.map((name, i) => {
        const beg = code.length;
        code += `void ${name}() { ${bodies[i]} }`;
        const end = code.length;
        code += ` // ${name} outside\n`;
        return { name, beg, end, deps: [] as number[] };
    });
    const expected = ranges.map(() => [] as number[]);
    names.forEach((name, callee) => {
        for (const match of code.matchAll(new RegExp('\\b' + name + '\\b', 'g'))) {
            const caller = ranges.findIndex(fn => match.index! > fn.beg && match.index! < fn.end);
            if (caller >= 0 && caller !== callee) expected[caller].push(callee);
        }
    });
    collectFunctionDependencies(code, ranges);
    expect(ranges.map(fn => fn.deps)).toEqual(expected);
}

it('preserves calls, overloads, recursion, macros and word boundaries', () => {
    compareWithOriginal(['f', 'foo', 'f', 'main', 'constructor', '_v2'], [
        'f(); foo(); f();', 'foo(); f();', 'main();', 'f(); _f(); 1f(); foo(); f(); /* _v2 */',
        '#define REF _v2\nfoo();', 'constructor(); 猫f();',
    ]);
    compareWithOriginal([], []);
});

it('matches original dependency order for large generated shaders', () => {
    const names = Array.from({ length: 160 }, (_, i) => 'frag' + (i % 91));
    compareWithOriginal(names, names.map((name, i) =>
        `${names[(i + 71) % names.length]}(); ${name}(); frag1(); frag13(); frag1();`));
});
