'use strict';

const { samplingWindow } = require('./playtest-quality.cjs');

const requestTimeoutMs = 450000;
// Recheck the SDK, dependencies and project after the browser finishes.
const finalizationMs = 30000;
const controlLimit = 3;
const holdTime = input => input.key ? input.holdMs ?? 60 : 0;
const responseWindow = step => step.timeoutMs ?? 2500;
const meshStep = plan => plan.meshEffect && (plan.meshEffect.afterStep ?? plan.steps.length);

// Each batch needs a fresh game and replays every step through its last control.
// Start with a short batch so the longest history is replayed the fewest times.
function* batches(plan) {
    const count = plan.steps.length;
    const references = new Set([plan.profilerHud?.afterStep, meshStep(plan)]);
    let start = 0;
    for (let end = count % controlLimit || controlLimit; end <= count; end += controlLimit) {
        // The player, every idle control and each distinct HUD/mesh reference boot independently.
        const checkpoints = [...references].filter(i => i === 0 && start === 0 || i > start && i <= end);
        yield { start, end, checkpoints, pageCount: 1 + end - start + checkpoints.length };
        start = end;
    }
}

function minimumReplayTime(plan) {
    let total = plan.quality?.performance ? samplingWindow(plan.quality.performance).timeoutMs : 0;
    let prefix = 0;
    for (const { start, end } of batches(plan)) {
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

module.exports = { requestTimeoutMs, controlLimit, holdTime, responseWindow, meshStep, batches, minimumReplayTime, replayTimeout, assertReplayBudget };
