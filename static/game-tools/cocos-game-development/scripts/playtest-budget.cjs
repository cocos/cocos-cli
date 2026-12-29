'use strict';

const { samplingWindow } = require('./playtest-quality.cjs');

const requestTimeoutMs = 450000;
// Recheck the SDK, dependencies and project after the browser finishes.
const finalizationMs = 30000;
const controlLimit = 3;
const holdTime = input => input.key ? input.holdMs ?? 60 : 0;
const responseWindow = step => step.timeoutMs ?? 2500;

// Each batch needs a fresh game and replays every step through its last control.
// Start with a short batch so the longest history is replayed the fewest times.
function* batches(count) {
    let start = 0;
    for (let end = count % controlLimit || controlLimit; end <= count; end += controlLimit) {
        yield { start, end };
        start = end;
    }
}

function minimumReplayTime(plan) {
    let total = plan.quality?.performance ? samplingWindow(plan.quality.performance).timeoutMs : 0;
    let prefix = 0;
    for (const { start, end } of batches(plan.steps.length)) {
        for (let i = start; i < end; i++) {
            const step = plan.steps[i];
            prefix += responseWindow(step);
            for (const input of step.inputs) prefix += holdTime(input);
        }
        total += prefix;
    }
    return total;
}

function replayTimeout(minimumMs, remainingMs = requestTimeoutMs) {
    const available = Math.floor(remainingMs - finalizationMs);
    if (available <= minimumMs) return 0;
    return Math.min(available, Math.max(110000, 45000 + 2 * minimumMs));
}

function assertReplayBudget(plan) {
    const minimumMs = minimumReplayTime(plan);
    if (!replayTimeout(minimumMs)) {
        throw new Error(`试玩预算不足。分批重放和采样至少需要 ${minimumMs} ms，须低于 ${requestTimeoutMs - finalizationMs} ms。请与开发者确认后拆分方案，保留全部验收要求。`);
    }
}

module.exports = { requestTimeoutMs, controlLimit, holdTime, responseWindow, batches, minimumReplayTime, replayTimeout, assertReplayBudget };
