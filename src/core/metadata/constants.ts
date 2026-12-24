export const METADATA_SCHEMA_VERSION = 3;
export const EXTRACTOR_VERSION = '3.0.1';
export const PROBE_VERSION = '1.0.0';

export const BUILTIN_MANIFEST_RELATIVE_PATH = 'bin/components.builtin.manifest.json';
export const METADATA_RULES_RELATIVE_PATH = 'static/metadata/rules.json';
export const ENGINE_DEV_CACHE_RELATIVE_PATH = 'bin/.cache/dev-cli';

export const CACHE_SUBDIR = 'builtin-manifest';
export const CACHE_LRU_MAX_ENTRIES = 16;

export const RACY_CLEAN_WINDOW_MS = 2_000;
export const MAX_SNAPSHOT_RETRIES = 2;
export const RUNTIME_WORKER_TIMEOUT_MS = 60_000;

export const MAX_USER_LAYER_BIT = 19;
export const MAX_LAYER_BIT = 31;

export const ATTR_DELIMITER = '$_$';

export const INSTANCE_SNAPSHOT_ASSET_CIDS: ReadonlySet<string> = new Set(['cc.SceneAsset', 'cc.Prefab']);

export const ENGINE_VALUE_TYPE_NAMES: ReadonlySet<string> = new Set([
    'Vec2',
    'Vec3',
    'Vec4',
    'Quat',
    'Color',
    'Size',
    'Rect',
    'Mat3',
    'Mat4',
]);

export const PRIMITIVE_CONSTRUCTOR_TO_TYPE: Readonly<Record<string, 'string' | 'number' | 'boolean'>> = {
    String: 'string',
    CCString: 'string',
    Number: 'number',
    CCInteger: 'number',
    CCFloat: 'number',
    Boolean: 'boolean',
    CCBoolean: 'boolean',
};

export const SERIALIZATION_IMPLICIT_DECORATORS: ReadonlySet<string> = new Set([
    'serializable',
    'formerlySerializedAs',
    'editorOnly',
]);

export const TYPE_SHORTHAND_DECORATORS: ReadonlySet<string> = new Set([
    'type',
    'integer',
    'float',
    'boolean',
    'string',
]);

export const STANDALONE_EDITOR_DECORATORS: ReadonlySet<string> = new Set([
    'editable',
    'visible',
    'readOnly',
    'displayName',
    'tooltip',
    'group',
    'range',
    'rangeStep',
    'slide',
    'multiline',
    'disallowAnimation',
    'displayOrder',
    'unit',
    'radian',
    'override',
    'serializable',
    'formerlySerializedAs',
    'editorOnly',
]);

export const CLASS_EDITOR_DECORATORS: ReadonlySet<string> = new Set([
    'requireComponent',
    'disallowMultiple',
    'executeInEditMode',
    'menu',
    'executionOrder',
    'help',
    'playOnFocus',
    'inspector',
    'icon',
    'uniquelyReferenced',
]);

export const SCRIPT_FILE_EXTENSIONS: ReadonlySet<string> = new Set(['.ts', '.js', '.mjs', '.cjs']);

export const ROSTER_ESCAPE_SUBSTRINGS: readonly string[] = [
    'setClassName',
    '_setClassId',
    'cc.Class(',
    'CCClass(',
    '_RF.push',
];

export const MODULE_PREFILTER_TOKENS: readonly string[] = [
    "'cc'",
    '"cc"',
    'cc.',
    '@',
    'ccclass',
    '_decorator',
    'Enum(',
    'ccenum(',
    'BitMask(',
    'setClassAttr',
    'setClassAlias',
    ...ROSTER_ESCAPE_SUBSTRINGS,
];
