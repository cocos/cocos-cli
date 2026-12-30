'use strict';

const { createHash } = require('node:crypto');

const specialists = new Map([
    ['effect', 'Effect 技术美术'],
    ['spine', 'Spine 技术美术'],
    ['render-engine', '图形或引擎工程师'],
]);
const sha = /^[0-9a-f]{64}$/;
const fileLine = /(\.(?:effect|[cm]?[jt]sx?|glsl|chunk|t?scene|t?prefab))(?::\d+(?::\d+)?|\(\d+,\s*\d+\))(?=\W|$)/g;
const shadow = /[^\s"']*[/\\]game-agent-web[/\\]work-[^/\\\s]+[/\\]game[/\\]/g;
const environment = /permission denied|(?:EACCES|EPERM|ENOSPC)\b|NODE_MODULE_VERSION|Cannot find module|\bauthentication failed\b|\bbrowserType\.launch\b|\bexecutable doesn.t exist\b/i;

function failureObservation(receipt) {
    const topic = receipt.engine_topic;
    const specialist = specialists.get(topic);
    if (receipt.status !== 'FAIL' || receipt.reused !== false || !specialist) return;
    const { source, plan_sha256: plan, sdk_initialization: sdk, stage, execution,
        build_exit_code: build, browser_exit_code: browser, diagnostic } = receipt;
    if (![source, plan].every(value => typeof value === 'string' && sha.test(value)) || !sdk) return;
    const identities = [];
    for (const entry of [sdk.cli, sdk.engine]) {
        if (!entry || ![entry.path, entry.version].every(value => typeof value === 'string' && value)) return;
        identities.push([entry.path, entry.version, entry.revision ?? null]);
    }
    const complete = execution === 'COMPLETED' && build === 0 && Number.isInteger(browser);
    if (stage === 'build') {
        if (!(execution === 'FAILED' && Number.isInteger(build) && build !== 0)
            && !(complete && [0, 1].includes(browser))) return;
    } else if (stage !== 'browser' || !complete || browser !== 1) return;
    if (typeof diagnostic !== 'string' || !diagnostic.trim() || environment.test(diagnostic)) return;
    const [first, second] = diagnostic.trim().split(/\r?\n/, 2);
    const reason = second?.startsWith('Reason:') ? `${first} ${second}` : first;
    const normalized = reason.replace(shadow, '').replace(fileLine, '$1').trim().replace(/\s+/g, ' ');
    // The existing receipt DB used Python json.dumps with a space after commas.
    const signatureInput = [plan, identities, stage, topic, normalized];
    const encode = item => Array.isArray(item) ? `[${item.map(encode).join(', ')}]` : JSON.stringify(item);
    return [specialist, createHash('sha256').update(encode(signatureInput)).digest('hex'), source];
}

module.exports = { failureObservation };
