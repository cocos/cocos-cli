"""Identify existing script bindings in a small single-scene game."""
import json
from pathlib import Path
import re
import uuid


def small_json(path, limit):
    with path.open('rb') as stream:
        data = stream.read(limit + 1)
    if len(data) > limit:
        raise ValueError('size limit')
    return json.loads(data)


def component_ids(value):
    # cocos-cli UUID.compressUUID supports a two- or five-digit hex prefix.
    code = uuid.UUID(value).hex
    digits = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
    yield str(uuid.UUID(value))
    for prefix in (2, 5):
        compressed = []
        for offset in range(prefix, 32, 3):
            bits = int(code[offset:offset + 3], 16)
            compressed.extend((digits[bits >> 6], digits[bits & 63]))
        yield code[:prefix] + ''.join(compressed)


def single_binding(project):
    assets = project / 'assets'
    if assets.is_symlink():
        return
    folders, scenes, scripts = [assets], [], {}
    found = 0
    while folders:
        for path in folders.pop().iterdir():
            found += 1
            if found > 128 or path.is_symlink():
                return
            if path.is_dir():
                folders.append(path)
            elif not path.is_file():
                continue
            elif path.suffix == '.scene':
                scenes.append(path)
                if len(scenes) > 1:
                    return
            elif path.name.endswith('.ts.meta'):
                script = path.with_suffix('')
                if not script.is_file() or script.is_symlink():
                    continue
                meta = small_json(path, 16384)
                if isinstance(meta, dict) and meta.get('importer') == 'typescript':
                    for kind in component_ids(meta['uuid']):
                        if kind in scripts:
                            return
                        scripts[kind] = script
    if not scripts or len(scenes) != 1:
        return
    rows = small_json(scenes[0], 1024 * 1024)
    if not isinstance(rows, list) or not rows or rows[0].get('__type__') != 'cc.SceneAsset':
        return

    def index(ref):
        value = ref['__id__']
        if type(value) is not int or not 0 <= value < len(rows):
            raise ValueError('invalid scene reference')
        return value

    root = index(rows[0]['scene'])
    if rows[root].get('__type__') != 'cc.Scene':
        return
    pending = [(root, '')]
    visited, matches = set(), []
    while pending:
        slot, parent = pending.pop()
        if slot in visited:
            return
        visited.add(slot)
        node = rows[slot]
        if node.get('_active') is False:
            continue
        name = node.get('_name') or ''
        if not re.fullmatch(r'[\w .-]{1,60}', name):
            return
        location = f'{parent}/{name}' if parent else name
        for ref in node.get('_components', []):
            component = rows[index(ref)]
            script = scripts.get(component.get('__type__'))
            if script and component.get('_enabled') is not False and index(component['node']) == slot:
                matches.append((script, location))
                if len(matches) > 1:
                    return
        pending.extend((index(ref), location) for ref in node.get('_children', []))
    if len(matches) == 1:
        script, location = matches[0]
        scene_path, script_path = (f.relative_to(project).as_posix() for f in (scenes[0], script))
        if all(re.fullmatch(r'[\w ./-]{1,140}', text) for text in (scene_path, script_path, location)):
            return f'场景 {scene_path} 已挂载 {script_path}，节点 {location}。'


def scene_hint(project):
    try:
        return single_binding(Path(project))
    except (OSError, ValueError, TypeError, KeyError, IndexError, AttributeError, RecursionError):
        return None
