"""Normalize complete observations from a connected host into a diffable capability map."""
import json
import re

from engine_sources import AREAS


MAX_BYTES = 8 * 1024 * 1024
MAX_CAPABILITIES = 8192
MAX_DEPTH = 64
NAME = re.compile(r'[A-Za-z0-9._@:$+-]{1,128}\Z')


def check_name(name):
    if (not isinstance(name, str) or not NAME.fullmatch(name) or name in ('.', '..')
            or name.casefold() == '@target' or re.match(r'^[A-Za-z]:(?!:)', name)):
        raise ValueError('能力名须为 1–128 位稳定机器标识，不可为路径或保留键 @target')


def check_json(value, depth=0):
    if depth > MAX_DEPTH:
        raise ValueError(f'观测 JSON 嵌套超过 {MAX_DEPTH} 层')
    if isinstance(value, dict):
        for key, child in value.items():
            if not isinstance(key, str):
                raise ValueError('JSON 对象的键必须是字符串')
            check_json(child, depth + 1)
    elif isinstance(value, list):
        for child in value:
            check_json(child, depth + 1)
    elif value is not None and not isinstance(value, (str, bool, int, float)):
        raise ValueError('观测必须是有效 JSON')


def normalize_schema(schema):
    """Sort known set-valued schema keywords. Leave defaults, tuples and extension data intact."""
    if not isinstance(schema, dict):
        return
    for field in ('required', 'type'):
        items = schema.get(field)
        if isinstance(items, list) and all(isinstance(item, str) for item in items):
            items.sort()
    for field in ('$defs', 'definitions', 'properties', 'patternProperties', 'dependentSchemas'):
        if isinstance(schema.get(field), dict):
            for subschema in schema[field].values():
                normalize_schema(subschema)
    for field in ('additionalProperties', 'propertyNames', 'items', 'contains', 'not', 'if', 'then', 'else',
                  'unevaluatedItems', 'unevaluatedProperties', 'additionalItems', 'contentSchema',
                  'prefixItems', 'allOf', 'anyOf', 'oneOf'):
        child = schema.get(field)
        if isinstance(child, list):
            for subschema in child:
                normalize_schema(subschema)
        elif isinstance(child, dict):
            normalize_schema(child)


def normalize_probe(area, document):
    """Return a new, name-keyed JSON object. Raises ValueError for partial or invalid inputs."""
    if area not in AREAS or not isinstance(document, dict):
        raise ValueError('观测需要有效主题及 JSON 对象')
    check_json(document)
    try:
        # A fresh sorted copy makes output independent of object insertion order and caller mutation.
        encoded = json.dumps(document, allow_nan=False, sort_keys=True, ensure_ascii=False,
                             separators=(',', ':')).encode('utf-8')
    except (ValueError, OverflowError, TypeError) as error:
        raise ValueError('观测包含无法表示为 JSON 的值') from error
    if len(encoded) > MAX_BYTES:
        raise ValueError(f'观测 JSON 超过 {MAX_BYTES} 字节')
    data = json.loads(encoded)

    if area != 'mcp':
        if len(data) > MAX_CAPABILITIES:
            raise ValueError('能力条目过多')
        for name in data:
            check_name(name)
        return data

    if 'jsonrpc' in data or 'result' in data or 'error' in data:
        if (data.get('jsonrpc') != '2.0' or type(data.get('id')) not in (str, int)
                or 'error' in data or 'tools' in data or not isinstance(data.get('result'), dict)):
            raise ValueError('需要成功的 JSON-RPC 2.0 tools/list 响应')
        data = data['result']
    if data.get('nextCursor') is not None:
        raise ValueError('tools/list 仍有 nextCursor，先取完全部页面再提交')
    tools = data.get('tools')
    if not isinstance(tools, list) or len(tools) > MAX_CAPABILITIES:
        raise ValueError(f'tools/list 需要完整的 tools 数组，最多 {MAX_CAPABILITIES} 项')
    result = {}
    for tool in tools:
        if not isinstance(tool, dict):
            raise ValueError('tools 数组的元素必须是对象')
        name = tool.get('name')
        check_name(name)
        if name in result:
            raise ValueError(f'重复的 MCP 工具名 {name}')
        if not isinstance(tool.get('inputSchema'), dict):
            raise ValueError(f'{name} 缺少有效的 inputSchema 对象')
        # Preserve tool extensions and annotations, including per-tool metadata. The transport
        # envelope, page-level metadata and presentation-only images do not affect invocation.
        entry = {k: v for k, v in tool.items() if k not in ('name', 'icons')}
        for field in ('inputSchema', 'outputSchema'):
            normalize_schema(entry.get(field))
        result[name] = entry
    return dict(sorted(result.items()))
