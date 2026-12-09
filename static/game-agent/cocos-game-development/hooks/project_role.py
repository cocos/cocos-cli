"""Recognize a Cocos specialist's scope from an actual playtest failure."""
import hashlib
import json
import re


SPECIALISTS = {
    'effect': 'Effect 技术美术',
    'spine': 'Spine 技术美术',
    'render-engine': '图形或引擎工程师',
}
SHA = re.compile(r'[0-9a-f]{64}')
FILE_LINE = re.compile(r'(\.(?:effect|[cm]?[jt]sx?|glsl|chunk|scene))(?::\d+(?::\d+)?|\(\d+,\s*\d+\))(?=\W|$)')
SHADOW = re.compile(r'[^\s"\']*[/\\]game-agent-web[/\\]work-[^/\\\s]+[/\\]game[/\\]')
ENVIRONMENT = re.compile(r'permission denied|(?:EACCES|EPERM|ENOSPC)\b|NODE_MODULE_VERSION|Cannot find module|'
                         r'\bauthentication failed\b|\bbrowserType\.launch\b|\bexecutable doesn.t exist\b', re.I)


def failure_observation(receipt):
    if receipt.get('status') != 'FAIL' or receipt.get('reused') is not False:
        return None
    topic = receipt.get('engine_topic')
    specialist = SPECIALISTS.get(topic) if isinstance(topic, str) else None
    if not specialist:
        return None
    source, plan = (receipt.get(name) for name in ('source', 'plan_sha256'))
    if not all(isinstance(value, str) and SHA.fullmatch(value) for value in (source, plan)):
        return None
    initialized = receipt.get('sdk_initialization')
    if not isinstance(initialized, dict):
        return None
    identities = []
    for name in ('cli', 'engine'):
        entry = initialized.get(name)
        if not isinstance(entry, dict) or not all(isinstance(entry.get(key), str) and entry[key] for key in ('path', 'version')):
            return None
        identities.append([entry['path'], entry['version'], entry.get('revision')])
    stage, execution = receipt.get('stage'), receipt.get('execution')
    build = receipt.get('build_exit_code')
    browser = receipt.get('browser_exit_code')
    complete = execution == 'COMPLETED' and type(build) is int and build == 0 and type(browser) is int
    if stage == 'build':
        # An Effect import error can surface in the browser after the builder exits zero.
        if not ((execution == 'FAILED' and type(build) is int and build != 0) or (complete and browser in (0, 1))):
            return None
    elif stage != 'browser' or not complete or browser != 1:
        return None
    diagnostic = receipt.get('diagnostic')
    if not isinstance(diagnostic, str) or not diagnostic.strip() or ENVIRONMENT.search(diagnostic):
        return None
    first, _, tail = diagnostic.strip().partition('\n')
    if tail.startswith('Reason:'):
        first += ' ' + tail.splitlines()[0]
    first = FILE_LINE.sub(r'\1', SHADOW.sub('', first))
    signature = hashlib.sha256(json.dumps([plan, identities, stage, topic, ' '.join(first.split())],
                                         ensure_ascii=False).encode()).hexdigest()
    return specialist, signature, source
