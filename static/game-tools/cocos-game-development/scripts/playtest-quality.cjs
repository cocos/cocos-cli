'use strict';

const defaultSamples = 60;
const fields = (item, allowed) => item && typeof item === 'object' && !Array.isArray(item)
    && Object.keys(item).length && Object.keys(item).every(key => allowed.includes(key));
const positive = value => Number.isFinite(value) && value > 0;
const byte = value => Number.isInteger(value) && value >= 0 && value <= 255;

function validate(spec) {
    if (spec === undefined) return;
    if (!fields(spec, ['performance', 'visual'])) throw new Error('Set quality.performance or quality.visual');
    if (spec.performance !== undefined) {
        const perf = spec.performance;
        if (!fields(perf, ['samples', 'maxP95Ms']) || !positive(perf.maxP95Ms)
            || (perf.samples !== undefined && !(Number.isInteger(perf.samples) && perf.samples >= 20 && perf.samples <= 180))) {
            throw new Error('quality.performance needs positive maxP95Ms and optionally 20–180 samples');
        }
    }
    if (spec.visual === undefined) return;
    if (!Array.isArray(spec.visual) || !spec.visual.length || spec.visual.length > 8) throw new Error('Set 1–8 quality.visual targets');
    for (const target of spec.visual) {
        if (!fields(target, ['region', 'color', 'tolerance', 'minRatio'])
            || !Array.isArray(target.region) || target.region.length !== 4
            || !target.region.every(n => Number.isFinite(n) && n >= 0 && n <= 1)
            || !Array.isArray(target.color) || target.color.length !== 3 || !target.color.every(byte)
            || (target.tolerance !== undefined && !(byte(target.tolerance) && target.tolerance <= 64))
            || !positive(target.minRatio) || target.minRatio > 1) {
            throw new Error('quality.visual needs a region, RGB color, minRatio in (0,1] and optional tolerance 0–64');
        }
        const [x, y, w, h] = target.region;
        if (x + w <= x || y + h <= y || x + w > 1 || y + h > 1) throw new Error('Invalid quality.visual region [x,y,width,height]');
    }
}

function samplingWindow({ samples = defaultSamples, maxP95Ms }) {
    // The first frame establishes the baseline. Allow 25% for scheduling and slow outliers.
    // Keep the existing floor and stay within the browser timer range even for huge budgets.
    const budget = Math.ceil((samples + 1) * maxP95Ms * 1.25);
    return { samples, timeoutMs: Math.min(0x7fffffff, Math.max(15000, budget)) };
}

function frameP95(intervals, samples) {
    if (!Array.isArray(intervals) || intervals.length !== samples || !intervals.every(positive)) {
        throw new Error('Missing quality.performance frame intervals');
    }
    return [...intervals].sort((a, b) => a - b)[Math.ceil(samples * 0.95) - 1];
}

// Recompute acceptance from the original budget and measurements. A status alone is not evidence.
function validateEvidence(spec, quality) {
    validate(spec);
    if (spec === undefined && quality === undefined) return true;
    if (!spec || quality?.status !== 'PASS' || !!spec.visual !== (quality.visual !== undefined)
        || !!spec.performance !== (quality.performance !== undefined)) {
        throw new Error('Missing or inconsistent quality evidence');
    }
    if (spec.visual) {
        const rows = quality.visual;
        if (quality.screenshot !== 'game-only.png' || !Array.isArray(rows) || rows.length !== spec.visual.length) {
            throw new Error('Missing quality.visual screenshot or targets');
        }
        for (const [i, expected] of spec.visual.entries()) {
            const row = rows[i];
            if (row?.status !== 'PASS' || JSON.stringify(row.region) !== JSON.stringify(expected.region)
                || JSON.stringify(row.color) !== JSON.stringify(expected.color)
                || row.tolerance !== (expected.tolerance ?? 12) || row.minRatio !== expected.minRatio
                || !Number.isSafeInteger(row.pixels) || row.pixels <= 0 || !Number.isSafeInteger(row.matched)
                || row.matched > row.pixels || row.ratio !== row.matched / row.pixels || row.ratio < expected.minRatio) {
                throw new Error(`Invalid or insufficient quality.visual[${i}] pixel evidence`);
            }
        }
    }
    if (spec.performance) {
        const { samples = defaultSamples, maxP95Ms } = spec.performance;
        const row = quality.performance;
        if (row?.status !== 'PASS' || row.maxP95Ms !== maxP95Ms || row.samples !== samples
            || row.p95Ms !== frameP95(row.intervalsMs, samples) || row.p95Ms > maxP95Ms) {
            throw new Error('Invalid or over-budget quality.performance evidence');
        }
    }
    return true;
}

module.exports = { validate, validateEvidence, frameP95, samplingWindow };
