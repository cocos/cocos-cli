'use strict';

const MAX_EDIT_DISTANCE = 128;

function lines(text) {
    if (!text) return [];
    const result = text.split(/\r\n|[\r\n\v\f\x1c-\x1e\x85\u2028\u2029]/);
    if (result.at(-1) === '') result.pop();
    return result;
}

function previousDiagonal(frontier, distance, diagonal) {
    return diagonal === -distance || (diagonal !== distance
        && (frontier.get(diagonal - 1) ?? -1) < (frontier.get(diagonal + 1) ?? -1)) ? diagonal + 1 : diagonal - 1;
}

function backtrack(trace, before, after) {
    const reversed = [];
    let old = before.length;
    let next = after.length;
    for (let distance = trace.length - 1; distance >= 0; distance--) {
        const frontier = trace[distance];
        const diagonal = previousDiagonal(frontier, distance, old - next);
        const oldStart = frontier.get(diagonal);
        const nextStart = oldStart - diagonal;
        while (old > oldStart && next > nextStart) {
            reversed.push(' ' + before[--old]);
            next--;
        }
        if (distance === 0) break;
        if (old === oldStart) reversed.push('+' + after[--next]);
        else reversed.push('-' + before[--old]);
    }
    return reversed.reverse();
}

function middleEdits(before, after) {
    if (before.length && after.length) {
        let frontier = new Map([[1, 0]]);
        const trace = [];
        for (let distance = 0; distance <= MAX_EDIT_DISTANCE; distance++) {
            trace.push(frontier);
            const nextFrontier = new Map();
            for (let diagonal = -distance; diagonal <= distance; diagonal += 2) {
                const previous = previousDiagonal(frontier, distance, diagonal);
                let old = frontier.get(previous) + (previous === diagonal + 1 ? 0 : 1);
                let next = old - diagonal;
                while (old < before.length && next < after.length && before[old] === after[next]) {
                    old++;
                    next++;
                }
                if (old >= before.length && next >= after.length) return backtrack(trace, before, after);
                nextFrontier.set(diagonal, old);
            }
            frontier = nextFrontier;
        }
    }
    // A total replacement is still well-defined; bound the work on unrelated large sources.
    return [...before.map(line => '-' + line), ...after.map(line => '+' + line)];
}

function edits(before, after) {
    let start = 0;
    while (start < before.length && start < after.length && before[start] === after[start]) start++;
    let oldEnd = before.length;
    let nextEnd = after.length;
    while (oldEnd > start && nextEnd > start && before[oldEnd - 1] === after[nextEnd - 1]) {
        oldEnd--;
        nextEnd--;
    }
    return [
        ...before.slice(0, start).map(line => ' ' + line),
        ...middleEdits(before.slice(start, oldEnd), after.slice(start, nextEnd)),
        ...before.slice(oldEnd).map(line => ' ' + line),
    ];
}

function range(offset, length) {
    if (length === 1) return String(offset + 1);
    return `${length ? offset + 1 : offset},${length}`;
}

function* unifiedDiff(before, after) {
    const operations = edits(lines(before), lines(after));
    const spans = [];
    const context = 2;
    for (let index = 0; index < operations.length; index++) {
        if (operations[index][0] === ' ') continue;
        const start = Math.max(0, index - context);
        const end = Math.min(operations.length, index + context + 1);
        const previous = spans.at(-1);
        if (previous && start <= previous[1]) previous[1] = end;
        else spans.push([start, end]);
    }
    if (!spans.length) return;
    yield '--- ';
    yield '+++ ';
    let oldOffset = 0;
    let nextOffset = 0;
    let position = 0;
    for (const [start, end] of spans) {
        while (position < start) {
            if (operations[position][0] !== '+') oldOffset++;
            if (operations[position][0] !== '-') nextOffset++;
            position++;
        }
        let oldLength = 0;
        let nextLength = 0;
        while (position < end) {
            if (operations[position][0] !== '+') oldLength++;
            if (operations[position][0] !== '-') nextLength++;
            position++;
        }
        yield `@@ -${range(oldOffset, oldLength)} +${range(nextOffset, nextLength)} @@`;
        for (let index = start; index < end; index++) yield operations[index];
        oldOffset += oldLength;
        nextOffset += nextLength;
    }
}

module.exports = { unifiedDiff };
