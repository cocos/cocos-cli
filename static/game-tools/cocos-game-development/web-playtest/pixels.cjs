'use strict';

// Playwright serializes this function into the isolated decoder page. Keep all
// geometry here so points, colour coverage and HUD masks use the decoded PNG size.
async function inspectPixels({ images, point, visual, rect, mesh }) {
    function snap(value) {
        const nearest = Math.round(value);
        // Account for adding normalized edges and scaling to pixels. A fixed
        // epsilon or rounding every coordinate would discard real partial pixels.
        return Math.abs(value - nearest) <= 2 * Number.EPSILON * value ? nearest : value;
    }

    function span(start, length, size) {
        const from = start * size;
        const to = (start + length) * size;
        const first = Math.floor(snap(from));
        const end = Math.ceil(snap(to));
        // A nonempty subpixel span can have both edges snap to the same integer.
        return first < end ? [first, end] : [Math.floor(from), Math.ceil(to)];
    }

    const frames = await Promise.all(images.map(async source => {
        const image = new Image();
        image.src = 'data:image/png;base64,' + source;
        await image.decode();
        const canvas = document.createElement('canvas');
        const width = canvas.width = image.width;
        const height = canvas.height = image.height;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(image, 0, 0);
        if (point) {
            const x = Math.min(width - 1, Math.floor(snap(point[0] * width)));
            const y = Math.min(height - 1, Math.floor(snap(point[1] * height)));
            return ctx.getImageData(x, y, 1, 1);
        }
        return ctx.getImageData(0, 0, width, height);
    }));
    if (point) return Array.from(frames[0].data).slice(0, 3);

    const { width, height, data } = frames[0];
    if (frames.some(frame => frame.width !== width || frame.height !== height)) throw new Error('HUD canvas size changed');
    function bounds([x, y, w, h]) {
        const [left, right] = span(x, w, width);
        const [top, bottom] = span(y, h, height);
        return { left, right, top, bottom };
    }

    if (visual) {
        return visual.map(({ region, color: [r, g, b], tolerance = 12 }) => {
            const { left, right, top, bottom } = bounds(region);
            let matched = 0;
            for (let row = top; row < bottom; row++) {
                for (let i = (row * width + left) * 4; i < (row * width + right) * 4; i += 4) {
                    if (Math.abs(data[i] - r) <= tolerance && Math.abs(data[i + 1] - g) <= tolerance
                        && Math.abs(data[i + 2] - b) <= tolerance) matched++;
                }
            }
            return { matched, pixels: (right - left) * (bottom - top) };
        });
    }

    const distance = (a, b, i) => Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i + 1] - b[i + 1]), Math.abs(a[i + 2] - b[i + 2]));
    if (mesh) {
        // Only count pixels changed by hiding the renderer and restored on re-enabling it.
        const [before, off, offAgain, after] = frames.map(frame => frame.data);
        let pixels = 0;
        for (let i = 0; i < before.length; i += 4) {
            if (distance(before, off, i) >= 12 && distance(before, after, i) <= 4 && distance(off, offAgain, i) <= 4) pixels++;
        }
        return pixels;
    }

    // Measure HUD overlap only on pixels belonging to the node, excluding transparent padding.
    const [player, visible, hidden, hiddenAgain, playerAgain, visibleAgain, noNode, restored] = frames.map(frame => frame.data);
    const { left, right, top, bottom } = bounds(rect ?? [0, 0, 1, 1]);
    let pixels = 0, affected = 0, uncertain = 0;
    for (let y = top; y < bottom; y++) for (let x = left; x < right; x++) {
        const i = 4 * (y * width + x);
        if (noNode && distance(hiddenAgain, noNode, i) < 12) continue;
        pixels++;
        if (distance(player, visible, i) > 8 || distance(player, playerAgain, i) > 8 || distance(visible, visibleAgain, i) > 8
            || distance(hidden, hiddenAgain, i) > 4 || (restored && distance(hiddenAgain, restored, i) > 4)) {
            uncertain++;
            continue;
        }
        const change = distance(visible, hidden, i);
        if (change >= 12) affected++;
        else if (change > 3) uncertain++;
    }
    const comparable = pixels >= 8 && uncertain <= Math.max(4, pixels * 0.1);
    let result = 'inconclusive';
    if (comparable && affected >= 8) result = 'overlap';
    else if (pixels >= 8 && affected === 0 && uncertain === 0) result = 'clear';
    return { result, pixels, affected, uncertain };
}

module.exports = { inspectPixels };
