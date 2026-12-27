import { z } from 'zod';
import { isAbsolute } from 'path';
import { ASSET_HANDLER_TYPES, SUPPORT_CREATE_TYPES } from '../../core/assets/@types/interface';
import { SchemaUrlOrUUID, SchemaUUIDOrPath, SchemaUrlOrUUIDOrPath, SchemaUrlOrPath } from '../base/schema-identifier';

export { SchemaUrlOrUUIDOrPath };

// Basic type definitions // 基础类型定义
export const SchemaDirOrDbPath = z.string().min(1).describe('Asset address, can be a file system path or a db:// protocol path'); // 资源地址，可以是文件系统路径或 db:// 协议路径
export const SchemaDbDirResult = z.object({
    dbPath: z.string().min(1).describe('Resource path after operation, using db:// protocol format'), // 操作后的资源路径，使用 db:// 协议格式
}).describe('Result of asset database directory operation'); // 资源数据库目录操作的结果

// JSON value type (recursive definition) // JSON 值类型（递归定义）
type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
const SchemaJsonValue: z.ZodType<JsonValue> = z.lazy(() =>
    z.union([
        z.string(),
        z.number(),
        z.boolean(),
        z.null(),
        z.array(SchemaJsonValue),
        z.record(z.string(), SchemaJsonValue),
    ])
);

// Asset metadata Schema // 资源元数据 Schema
const SchemaAssetMeta: z.ZodType<any> = z.lazy(() => z.object({
    ver: z.string().describe('Version number'), // 版本号
    importer: z.enum(ASSET_HANDLER_TYPES as any).describe('Importer name, corresponding to asset handler type'), // 导入器名称，对应资源处理器类型
    imported: z.boolean().describe('Whether imported'), // 是否已导入
    uuid: z.string().describe('Asset unique identifier'), // 资源唯一标识
    files: z.array(z.string()).describe('List of associated files'), // 关联的文件列表
    subMetas: z.record(z.string(), SchemaAssetMeta).describe('Sub-asset metadata map'), // 子资源元数据映射
    userData: z.record(z.string(), SchemaJsonValue).describe('User custom data'), // 用户自定义数据
    displayName: z.string().describe('Display name').optional(), // 显示名称
    id: z.string().describe('Asset ID, only sub-assets have this field').optional(), // 资源 ID , 子资源才有此字段
    name: z.string().describe('Asset name').optional(), // 资源名称
}));

// Redirect information Schema // 重定向信息 Schema
const SchemaRedirectInfo = z.object({
    type: z.string().describe('Type of redirected asset'), // 跳转资源的类型
    uuid: z.string().describe('UUID of redirected asset'), // 跳转资源的 UUID
}).describe('Asset redirection information'); // 资源重定向信息

// Parent asset information Schema // 父级资源信息 Schema
const SchemaParentInfo = z.object({
    source: z.string().describe('URL address of parent asset'), // 父级资源的 URL 地址
    library: z.record(z.string(), z.string()).describe('Imported asset map of parent asset'), // 父级资源的导入资源映射表
    uuid: z.string().describe('UUID of parent asset'), // 父级资源的 UUID
}).describe('Parent asset information'); // 父级资源信息

// File name check configuration Schema // 文件名检查配置 Schema
const SchemaFileNameCheckConfig = z.object({
    type: z.string().describe('Check type'), // 检查类型
    value: z.union([z.string(), z.array(z.string())]).optional().describe('Check value'), // 检查值
}).describe('File name check configuration'); // 文件名检查配置

// Create menu information Schema // 创建菜单信息 Schema
const SchemaCreateMenuInfo: z.ZodType<any> = z.lazy(() => z.object({
    label: z.string().describe('New menu name, supports i18n:xxx'), // 新建菜单名称，支持 i18n:xxx
    fullFileName: z.string().optional().describe('Default file name created with suffix'), // 创建的默认文件名称带后缀
    template: z.string().optional().describe('Asset file template address, e.g. db://xxx/ani, supports url and absolute path'), // 资源文件模板地址，例如 db://xxx/ani，支持 url 与绝对路径
    handler: z.string().optional().describe('Handler name of the created type, defaults to current handler name'), // 创建类型的 handler 名称，默认为当前处理器名称
    name: z.string().optional().describe('Create asset template name, used as unique identifier for template selection'), // 创建资源模板名称，作为创建的模板选择的唯一标识符
}));

// Asset database information Schema // 资源数据库信息 Schema
const SchemaAssetDBInfo = z.object({
    name: z.string().describe('Database name'), // 数据库名称
    target: z.string().describe('Asset directory path'), // 资源目录路径
    library: z.string().describe('Library file path'), // 库文件路径
    temp: z.string().describe('Temporary file path'), // 临时文件路径
    state: z.enum(['none', 'start', 'startup', 'refresh']).describe('Current startup state of the database'), // 当前数据库的启动状态
    visible: z.boolean().describe('Whether the database is visible'), // 数据库是否可见
    preImportExtList: z.array(z.string()).describe('Asset suffixes to pre-import'), // 提前预导入的资源后缀
    readonly: z.boolean().optional().describe('Whether read-only'), // 是否只读
}).describe('Asset database information'); // 资源数据库信息

// Complete asset information Schema // 完整的资源信息 Schema
export const SchemaAssetInfo: z.ZodType<any> = z.lazy(() => z.object({
    // Required fields // 必需字段
    name: z.string().describe('Asset name'), // 资源名字
    source: z.string().describe('URL address'), // URL 地址
    loadUrl: z.string().describe('Loader loading hierarchy address, mainly used for splicing asset url loading in scripts'), // loader 加载的层级地址，主要用于在脚本内加载资源 url 的拼接
    url: z.string().describe('Loader loading address (including extension)'), // loader 加载地址（包含扩展名）
    file: z.string().describe('Absolute path'), // 绝对路径
    uuid: z.string().describe('Unique ID of the asset'), // 资源的唯一 ID
    importer: z.enum(ASSET_HANDLER_TYPES as any).describe('Importer name used, corresponding to asset handler type'), // 使用的导入器名字，对应资源处理器类型
    imported: z.boolean().describe('Whether the import process is finished'), // 是否结束导入过程
    invalid: z.boolean().describe('Whether import was successful'), // 是否导入成功
    type: z.string().describe('Asset type, e.g. cc.ImageAsset'), // 资源类型，如 cc.ImageAsset
    isDirectory: z.boolean().describe('Whether it is a folder'), // 是否是文件夹
    library: z.record(z.string(), z.string()).describe('Map of imported assets'), // 导入资源的映射表

    // Optional fields (dataKeys scope) // 可选字段（dataKeys 作用范围）
    isBundle: z.boolean().optional().describe('Whether it is an asset bundle'), // 是否是 asset bundle
    displayName: z.string().optional().describe('Name used for asset display'), // 资源用于显示的名字
    readonly: z.boolean().optional().describe('Whether read-only'), // 是否只读
    visible: z.boolean().optional().describe('Whether to display'), // 是否显示
    subAssets: z.record(z.string(), SchemaAssetInfo).optional().describe('Sub-asset map'), // 子资源映射表
    instantiation: z.string().optional().describe('Extension for virtual assets that can be instantiated into entities'), // 虚拟资源可实例化成实体的扩展名
    redirect: SchemaRedirectInfo.optional().describe('Redirect to asset'), // 跳转指向资源
    meta: SchemaAssetMeta.optional().describe('Asset metadata'), // 资源元数据
    parent: SchemaParentInfo.optional().describe('Parent asset information'), // 父级资源信息
    extends: z.array(z.string()).optional().describe('Asset inheritance chain information'), // 资源的继承链信息
    mtime: z.number().optional().describe('Modification time of asset file'), // 资源文件的修改时间
    depends: z.array(z.string()).optional().describe('List of dependent asset UUIDs'), // 依赖的资源 UUID 列表
    dependeds: z.array(z.string()).optional().describe('List of depended asset UUIDs'), // 被依赖的资源 UUID 列表
}));

// Asset query related // 资源查询相关
export const SchemaDataKeys = z.array(z.string().min(1)).optional().describe('List of asset information fields to query'); // 需要查询的资源信息字段列表
export const SchemaQueryAssetsOption = z.object({
    compatibleFormat: z.boolean().optional().describe('Limit project scenes and prefabs to the active sceneFormat (default true). Pass false to include all formats.'),
    ccType: z.union([z.string().min(1), z.array(z.string().min(1))]).optional().describe('Asset type, e.g. "cc.ImageAsset", can be single or array'), // 资源类型，如 "cc.ImageAsset"，可以是单个或数组
    isBundle: z.boolean().optional().describe('Whether to filter asset bundle information'), // 是否筛选 asset bundle 信息
    importer: z.union([z.string().min(1), z.array(z.string().min(1))]).optional().describe('Importer name, can be single or array'), // 导入器名称，可以是单个或数组
    pattern: z.string().min(1).optional().describe('Path matching pattern, supports globs format'), // 路径匹配模式，支持 globs 格式
    extname: z.union([z.string().min(1), z.array(z.string().min(1))]).optional().describe('Extension matching, can be single or array'), // 扩展名匹配，可以是单个或数组
}).optional().describe('Asset query options'); // 资源查询选项

// Asset creation related // 资源创建相关
export const SchemaSupportCreateType = z.enum(SUPPORT_CREATE_TYPES as any).describe('Supported asset handler types for creation'); // 支持创建的资源处理器类型
export const SchemaTargetPath = z.string().min(1).describe('Target path, asset will be created or imported to this path'); // 目标路径，资源将被创建或导入到此路径
export const SchemaBaseName = z.string().min(1).describe('Base name, asset will be created or imported to this name'); // 基础名称，资源将被创建或导入到此名称
export const SchemaAssetNewName = z.string()
    .min(1)
    .refine((value) => value !== '.' && value !== '..' && !value.startsWith('db://') && !/[\\/]/.test(value), {
        message: 'New name must be a single file or directory name, not a path',
    })
    .describe('New asset name in the current directory. For file assets, include the file extension.'); // 新的资源名称，仅用于当前目录下重命名；文件资源需要包含后缀名
export const SchemaAssetOperationOption = z.object({
    overwrite: z.boolean().optional().describe('Whether to force overwrite existing files, default false'), // 是否强制覆盖已存在的文件，默认 false
    rename: z.boolean().optional().describe('Whether to automatically rename conflicting files, default false'), // 是否自动重命名冲突文件，默认 false
}).optional().describe('Asset operation options'); // 资源操作选项

export const SchemaCreateAssetByTypeOptions = z.object({
    overwrite: z.boolean().optional().describe('Whether to force overwrite existing files, default false'), // 是否强制覆盖已存在的文件，默认 false
    rename: z.boolean().optional().describe('Whether to automatically rename conflicting files, default false'), // 是否自动重命名冲突文件，默认 false
    templateName: z.string().min(1).optional().describe('Specified template name, default is default'), // 指定的模板名称，默认为 default
    content: z.string().optional().describe('Asset content, supports string and Buffer types, when both content and template are passed, content is used first to create file'), // 资源内容，支持字符串和 Buffer 类型，当 content 与 template 都传递时，优先使用 content 创建文件
    uuid: z.string().min(1).optional().describe('Specify uuid, since uuid may also conflict, uuid will be automatically reassigned when conflict occurs'), // 指定 uuid ，由于 uuid 也有概率冲突，uuid 冲突时会自动重新分配 uuid
    userData: z.record(z.string().min(1), SchemaJsonValue).optional().describe('Some userData default configuration values specified when creating new asset'), // 新建资源时指定的一些 userData 默认配置值
}).optional().describe('Options for creating asset by type'); // 按类型创建资源选项

export const SchemaCreateAssetOptions = z.object({
    overwrite: z.boolean().optional().describe('Whether to force overwrite existing files, default false'), // 是否强制覆盖已存在的文件，默认 false
    rename: z.boolean().optional().describe('Whether to automatically rename conflicting files, default false'), // 是否自动重命名冲突文件，默认 false
    content: z.string().optional().describe('Asset content, supports string and Buffer types, when both content and template are passed, content is used first to create file, creates folder when not passed'), // 资源内容，支持字符串和 Buffer 类型，当 content 与 template 都传递时，优先使用 content 创建文件，不传递时创建文件夹
    target: z.string().min(1).describe('Output address for asset creation. Prefer an asset-db URL starting with db://, for example db://assets/scripts/GameManager.ts. You may also pass an absolute file path inside an asset database root such as the project assets directory.'), // 资源创建的输出地址。优先使用 db:// 开头的 asset-db URL，例如 db://assets/scripts/GameManager.ts。也可以传位于项目资源数据库根目录内的绝对路径。
    template: z.string().min(1).optional().describe('Asset file template address. Use an asset-db URL starting with db://, for example db://internal/default_file_content/animation.anim, or an absolute file path to an existing template file. This is not a web URL.'), // 资源文件模板地址。使用 db:// 开头的 asset-db URL，例如 db://internal/default_file_content/animation.anim，或指向现有模板文件的绝对路径；不是 Web URL。
    uuid: z.string().min(1).optional().describe('Specify uuid, since uuid may also conflict, uuid will be automatically reassigned when conflict occurs'), // 指定 uuid ，由于 uuid 也有概率冲突，uuid 冲突时会自动重新分配 uuid
    userData: z.record(z.string().min(1), SchemaJsonValue).optional().describe('Some userData default configuration values specified when creating new asset'), // 新建资源时指定的一些 userData 默认配置值
    customOptions: z.record(z.string().min(1), SchemaJsonValue).optional().describe('Pass some custom configuration information, can be used in custom asset handler'), // 传递一些自定义配置信息，可以在自定义资源处理器内使用
}).describe('Create asset options'); // 创建资源选项

// Asset import related // 资源导入相关
export const SchemaSourcePath = z.string().min(1).describe('Source file path, location of asset file to import'); // 源文件路径，要导入的资源文件位置

// Asset save related // 资源保存相关
export const SchemaSaveAssetPath = SchemaUrlOrUUIDOrPath.describe('Required existing asset URL, UUID, or file path to save. This must refer to an asset that already exists in the asset database.'); // 保存已有资源时使用的 URL、UUID 或文件路径
export const SchemaAssetData = z.string().min(1).describe('Required complete file content to save. Do not omit this field, pass an empty string, or pass partial/truncated script content.'); // 要保存的完整资源数据

// Serialized asset data related // 序列化资源数据相关
export const SchemaSerializedAssetProperty: z.ZodType<any> = z.lazy(() => z.object({
    name: z.string().optional().describe('Property name'), // 属性名
    value: z.any().describe('Property value or nested property map'), // 属性值或嵌套属性映射
    default: z.any().optional().describe('Default value'), // 默认值
    type: z.string().optional().describe('Cocos class or value type'), // Cocos 类或值类型
    path: z.string().optional().describe('Dump property path'), // dump 属性路径
    readonly: z.boolean().optional().describe('Whether property is read-only'), // 是否只读
    visible: z.boolean().optional().describe('Whether property is visible'), // 是否可见
    isArray: z.boolean().optional().describe('Whether property value is an array'), // 是否数组
    enumList: z.array(z.unknown()).optional().describe('Enum option list'), // 枚举选项列表
    optionalTypes: z.array(z.string()).optional().describe('Optional concrete types for variable type properties'), // 可变类型的可选类型列表
    elementTypeData: z.lazy(() => SchemaSerializedAssetProperty).optional().describe('Default dump data for array elements'), // 数组元素默认 dump
}).passthrough().describe('Creator-compatible serialized asset IProperty dump'));

export const SchemaSerializedAssetDump = z.union([
    z.record(z.string(), SchemaSerializedAssetProperty),
    SchemaSerializedAssetProperty,
]).describe('Creator-compatible serialized asset dump. PhysicsMaterial returns a property map, RenderPipeline returns a top-level IProperty.');

export const SchemaSerializedAssetPatch = z.union([
    SchemaSerializedAssetDump,
    z.record(z.string(), z.any()),
]).describe('Serialized asset patch. Prefer IProperty or full dump patches; raw value maps are accepted only for convenience.');

// Material API related // Material API 相关
export const SchemaMaterialEffectNameOrUuid = z.string().min(1).describe('Effect UUID, asset URL/path, or effect name');
export const SchemaMaterialEffectInfo = z.object({
    uuid: z.string().min(1).describe('Effect asset UUID'),
    name: z.string().describe('Effect name'),
    hideInEditor: z.boolean().optional().describe('Whether this effect should be hidden in editor UI'),
    assetPath: z.string().describe('Effect asset file path or URL'),
}).describe('Material effect list item');

export const SchemaMaterialPassDump = z.object({
    index: z.number().int().nonnegative().describe('Pass index'),
    name: z.string().optional().describe('Pass name'),
    phase: z.string().optional().describe('Render phase'),
    switch: SchemaSerializedAssetProperty.optional().describe('Pass switch define dump'),
    propertyIndex: SchemaSerializedAssetProperty.describe('Property source pass index dump'),
    props: z.array(SchemaSerializedAssetProperty).describe('Material property dumps'),
    defines: z.array(SchemaSerializedAssetProperty).describe('Material define dumps'),
    states: SchemaSerializedAssetProperty.describe('Pipeline state dump'),
}).describe('Material pass dump');

export const SchemaMaterialTechniqueDump = z.object({
    name: z.string().optional().describe('Technique name'),
    passes: z.array(SchemaMaterialPassDump).describe('Technique pass dumps'),
}).describe('Material technique dump');

export const SchemaMaterialDump = z.object({
    effect: z.string().min(1).describe('Referenced effect UUID'),
    technique: z.number().int().nonnegative().describe('Selected technique index'),
    data: z.array(SchemaMaterialTechniqueDump).describe('Technique dump list'),
}).describe('Creator-compatible Material dump');

// Return value Schema // 返回值 Schema
export const SchemaAssetInfoResult = SchemaAssetInfo.nullable().describe('Asset detailed information object, including name, type, path, UUID, etc.'); // 资源详细信息对象，包含名称、类型、路径、UUID 等字段
export const SchemaAssetMetaResult = SchemaAssetMeta.nullable().describe('Asset metadata object, including import configuration, user data, etc.'); // 资源元数据对象，包含导入配置、用户数据等
export const SchemaCreateMapResult = z.array(SchemaCreateMenuInfo).describe('List of creatable asset menus'); // 可创建资源菜单列表
export const SchemaAssetInfosResult = z.array(SchemaAssetInfo).describe('List of asset information'); // 资源信息列表
export const SchemaAssetDBInfosResult = z.array(SchemaAssetDBInfo).describe('List of asset database information'); // 资源数据库信息列表
export const SchemaCreatedAssetResult = SchemaAssetInfo.nullable().describe('Created asset information object'); // 创建的资源信息对象
export const SchemaImportedAssetResult = z.array(SchemaAssetInfo).describe('Imported asset information array, includes folder and all its sub-assets information when importing folder'); // 导入的资源信息数组，当导入文件夹时会包含文件夹及其所有子资源的信息
export const SchemaReimportResult = SchemaAssetInfo.nullable().describe('Re-import operation result'); // 重新导入操作结果
export const SchemaSaveAssetResult = SchemaAssetInfo.nullable().describe('Asset information object after saving asset'); // 保存资源后的资源信息对象
export const SchemaSerializedAssetResult = z.object({
    uuid: z.string().describe('Asset UUID'), // 资源 UUID
    url: z.string().describe('Asset db URL'), // 资源 db URL
    type: z.string().describe('Cocos asset type'), // Cocos 资源类型
    importer: z.string().describe('Asset importer name'), // 资源导入器名称
    dump: SchemaSerializedAssetDump.describe('Creator-compatible raw dump'), // Creator 兼容 raw dump
}).nullable().describe('Serialized asset query/save result'); // 序列化资源 query/save 结果
export const SchemaMaterialEffectsResult = z.record(z.string(), SchemaMaterialEffectInfo).describe('Available material effects keyed by effect UUID');
export const SchemaMaterialEffectResult = z.array(SchemaMaterialTechniqueDump).describe('Material effect technique dump list');
export const SchemaMaterialResult = SchemaMaterialDump.describe('Material dump result');
export const SchemaRefreshImportError = z.object({
    url: z.string().describe('Asset db:// URL (or path) that failed to import'),
    uuid: z.string().optional().describe('Asset UUID when assigned'),
    importer: z.string().describe('Importer handler name (for example effect, material, scene, typescript)'),
    message: z.string().describe('Import or compilation error message'),
    preexisting: z.boolean().optional().describe('True when the asset was already invalid before this refresh and not re-imported'),
}).describe('Asset import error encountered during refresh');

export const SchemaRefreshDirResult = z.object({
    importErrors: z.array(SchemaRefreshImportError).describe('Assets that reported import or reference errors during or remaining after this refresh'),
    truncated: z.boolean().optional().describe('True when more import errors occurred than returned in importErrors'),
}).nullable().describe('Refresh asset directory result');
export const SchemaUUIDResult = z.string().nullable().describe('Unique identifier UUID of the asset'); // 资源的唯一标识符 UUID
export const SchemaPathResult = z.string().nullable().describe('File system path of the asset'); // 资源的文件系统路径
export const SchemaUrlResult = z.string().nullable().describe('Database URL address of the asset'); // 资源的数据库 URL 地址
export const SchemaAnimationMaskJoint: z.ZodType<any> = z.lazy(() => z.object({
    path: z.string().min(1).describe('Joint path relative to the skeleton root, for example "spine/leftArm"'), // 相对骨骼根节点的关节路径
    enabled: z.boolean().describe('Whether this joint is enabled in the animation mask'), // 关节是否启用
    children: z.array(SchemaAnimationMaskJoint).optional().describe('Child joint masks'), // 子关节遮罩
}));
export const SchemaAnimationMaskDump = z.object({
    version: z.literal(1).describe('Animation mask DTO schema version'), // DTO 版本
    assetUuid: z.string().min(1).describe('AnimationMask asset UUID'), // AnimationMask 资源 UUID
    rootEnabled: z.boolean().optional().describe('Whether the empty-path root joint is enabled when present in the source'), // 仅源文件存在根关节时返回
    joints: z.array(SchemaAnimationMaskJoint).describe('Animation mask joint tree'), // 关节遮罩树
}).describe('Stable AnimationMask DTO for panel and CLI consumption'); // 面板/CLI 专用稳定 AnimationMask DTO
export const SchemaAnimationMaskChanges = z.array(z.object({
    path: z.string().min(1).describe('Joint path to update'), // 要更新的关节路径
    enabled: z.boolean().describe('New enabled state'), // 新的启用状态
    recursive: z.boolean().optional().describe('Whether to apply the change to descendant joint paths. Defaults to false.'), // 是否递归更新子树
})).describe('AnimationMask path patch list'); // AnimationMask 路径 patch 列表
export const SchemaVoidResult = z.null().describe('No result data'); // 无返回数据

// Asset operation related // 资源操作相关
export const SchemaQueryAssetType = z.enum(['asset', 'script', 'all']).describe('Query asset type: asset (normal asset), script (script), all (all)'); // 查询资源类型：asset(普通资源)、script(脚本)、all(全部)
export const SchemaFilterPluginOptions = z.object({
    loadPluginInEditor: z.boolean().optional().describe('Whether to load plugin in editor'), // 是否在编辑器中加载插件
    loadPluginInWeb: z.boolean().optional().describe('Whether to load plugin in Web platform'), // 是否在 Web 平台加载插件
    loadPluginInNative: z.boolean().optional().describe('Whether to load plugin in native platform'), // 是否在原生平台加载插件
    loadPluginInMiniGame: z.boolean().optional().describe('Whether to load plugin in mini-game platform'), // 是否在小游戏平台加载插件
}).optional().describe('Plugin filter options'); // 插件筛选选项

export const SchemaPluginScriptInfo = z.object({
    uuid: z.string().describe('UUID of plugin script'), // 插件脚本的 UUID
    file: z.string().describe('File path of plugin script'), // 插件脚本的文件路径
    url: z.string().describe('URL address of plugin script'), // 插件脚本的 URL 地址
}).describe('Plugin script information'); // 插件脚本信息

export const SchemaAssetMoveTarget = z.string()
    .trim()
    .min(1)
    .refine(value => /^db:\/\/[^/]+(?:\/.*)?$/.test(value) || isAbsolute(value), {
        message: 'The move target must be an Asset DB URL or an absolute path.',
    })
    .describe('Target asset path as a db:// Asset DB URL or an absolute file system path.');

export const SchemaAssetMoveOptions = z.object({
    overwrite: z.boolean().optional().describe('Whether to force overwrite existing files, default false'), // 是否强制覆盖已存在的文件，默认 false
    rename: z.boolean().optional().describe('Whether to automatically rename conflicting files, default false'), // 是否自动重命名冲突文件，默认 false
    preflightToken: z.string().min(1).optional().describe('Single-use token returned by preflightMoveAsset. Changed requests or asset state are rejected before moving.'),
}).optional().describe('Asset move options'); // 资源移动选项

export const SchemaAssetMovePreflightResult = z.discriminatedUnion('action', [
    z.object({
        action: z.literal('move'),
        preflightToken: z.string(),
    }),
    z.object({
        action: z.literal('choose-conflict-handling'),
        preflightToken: z.string(),
        conflict: z.object({
            sourceUrl: z.string(),
            targetUrl: z.string(),
            sourceIsDirectory: z.boolean(),
            targetIsDirectory: z.boolean().nullable(),
        }),
    }),
]).describe('Move preflight facts and a single-use observation token. No files are moved or reserved.');

export type TAssetMovePreflightResult = z.infer<typeof SchemaAssetMovePreflightResult>;

export const SchemaAssetRenameOptions = z.object({
    overwrite: z.boolean().optional().describe('Whether to force overwrite existing files, default false'), // 是否强制覆盖已存在的文件，默认 false
    rename: z.boolean().optional().describe('Whether to automatically rename conflicting files, default false'), // 是否自动重命名冲突文件，默认 false
}).optional().describe('Asset rename options'); // 资源重命名选项

export const SchemaUpdateUserDataOptions = z.object({
    handler: z.string().min(1).describe('Asset handler name'), // 资源处理器名称
    key: z.string().min(1).describe('Configuration key name to update'), // 要更新的配置键名
    value: z.any().describe('Configuration value to set'), // 要设置的配置值
}).describe('Update user data options'); // 更新用户数据选项

// Independent parameter Schema for updating default user data // 更新默认用户数据的独立参数 Schema
export const SchemaUserDataHandler = z.string().min(1).describe('Asset handler name'); // 资源处理器名称

export type TDirOrDbPath = z.infer<typeof SchemaDirOrDbPath>;
export type TBaseName = z.infer<typeof SchemaBaseName>;
export type TDbDirResult = z.infer<typeof SchemaDbDirResult>;
export type TUrlOrUUIDOrPath = z.infer<typeof SchemaUrlOrUUIDOrPath>;
export type TSaveAssetPath = z.infer<typeof SchemaSaveAssetPath>;
export type TUUIDOrPath = z.infer<typeof SchemaUUIDOrPath>;
export type TUrlOrUUID = z.infer<typeof SchemaUrlOrUUID>;
export type TUrlOrPath = z.infer<typeof SchemaUrlOrPath>;
export type TDataKeys = z.infer<typeof SchemaDataKeys>;
export type TQueryAssetsOption = z.infer<typeof SchemaQueryAssetsOption> | undefined;
export type TSupportCreateType = z.infer<typeof SchemaSupportCreateType>;
export type TTargetPath = z.infer<typeof SchemaTargetPath>;
export type TAssetNewName = z.infer<typeof SchemaAssetNewName>;
export type TAssetOperationOption = z.infer<typeof SchemaAssetOperationOption> | undefined;
export type TSourcePath = z.infer<typeof SchemaSourcePath>;
export type TAssetData = z.infer<typeof SchemaAssetData>;
export type TSerializedAssetPatch = z.infer<typeof SchemaSerializedAssetPatch>;
export type TMaterialEffectNameOrUuid = z.infer<typeof SchemaMaterialEffectNameOrUuid>;
export type TMaterialDump = z.infer<typeof SchemaMaterialDump>;
export type TAssetInfoResult = z.infer<typeof SchemaAssetInfoResult>;
export type TAssetMetaResult = z.infer<typeof SchemaAssetMetaResult>;
export type TCreateMapResult = z.infer<typeof SchemaCreateMapResult>;
export type TAssetInfosResult = z.infer<typeof SchemaAssetInfosResult>;
export type TAssetDBInfosResult = z.infer<typeof SchemaAssetDBInfosResult>;
export type TCreatedAssetResult = z.infer<typeof SchemaCreatedAssetResult>;
export type TCreateAssetByTypeOptions = z.infer<typeof SchemaCreateAssetByTypeOptions>;
export type TCreateAssetOptions = z.infer<typeof SchemaCreateAssetOptions>;
export type TImportedAssetResult = z.infer<typeof SchemaImportedAssetResult>;
export type TReimportResult = z.infer<typeof SchemaAssetInfoResult>;
export type TSaveAssetResult = z.infer<typeof SchemaSaveAssetResult>;
export type TSerializedAssetResult = z.infer<typeof SchemaSerializedAssetResult>;
export type TMaterialEffectsResult = z.infer<typeof SchemaMaterialEffectsResult>;
export type TMaterialEffectResult = z.infer<typeof SchemaMaterialEffectResult>;
export type TMaterialResult = z.infer<typeof SchemaMaterialResult>;
export type TRefreshDirResult = z.infer<typeof SchemaRefreshDirResult>;
export type TUUIDResult = z.infer<typeof SchemaUUIDResult>;
export type TPathResult = z.infer<typeof SchemaPathResult>;
export type TUrlResult = z.infer<typeof SchemaUrlResult>;
export type TAnimationMaskDump = z.infer<typeof SchemaAnimationMaskDump>;
export type TAnimationMaskChanges = z.infer<typeof SchemaAnimationMaskChanges>;
export type TVoidResult = z.infer<typeof SchemaVoidResult>;
export type TQueryAssetType = z.infer<typeof SchemaQueryAssetType>;
export type TFilterPluginOptions = z.infer<typeof SchemaFilterPluginOptions>;
export type TPluginScriptInfo = z.infer<typeof SchemaPluginScriptInfo>;
export type TAssetMoveOptions = z.infer<typeof SchemaAssetMoveOptions>;
export type TAssetRenameOptions = z.infer<typeof SchemaAssetRenameOptions>;
export type TUpdateUserDataOptions = z.infer<typeof SchemaUpdateUserDataOptions>;
export type TUserDataHandler = z.infer<typeof SchemaUserDataHandler>;

// Update Asset User Data related Schema // Update Asset User Data 相关 Schema
export const SchemaUpdateAssetUserData = z.record(z.string(), z.any()).describe('Complete asset userData object to replace the existing userData'); // 用于整体替换现有 userData 的完整资源 userData 对象
export type TUpdateAssetUserData = z.infer<typeof SchemaUpdateAssetUserData>;

export const SchemaUpdateAssetUserDataPath = z.string().min(1).describe('User data path, separated by dots, e.g. "texture.wrapMode"'); // 用户数据路径，使用点号分隔，如 "texture.wrapMode"
export type TUpdateAssetUserDataPath = z.infer<typeof SchemaUpdateAssetUserDataPath>;

export const SchemaUpdateAssetUserDataValue = z.any().describe('User data value to set'); // 要设置的用户数据值
export type TUpdateAssetUserDataValue = z.infer<typeof SchemaUpdateAssetUserDataValue>;

export const SchemaUpdateAssetUserDataResult = z.any().describe('Updated user data object'); // 更新后的用户数据对象
export type TUpdateAssetUserDataResult = z.infer<typeof SchemaUpdateAssetUserDataResult>;

// Recursively defined user data configuration item // 递归定义用户数据配置项
const SchemaUserDataConfigItem: z.ZodType<any> = z.lazy(() => z.object({
    key: z.string().optional().describe('Unique identifier'), // 唯一标识符
    label: z.string().optional().describe('Display name of configuration, if translation is needed, pass i18n:${key}'), // 配置显示的名字，如果需要翻译，则传入 i18n:${key}
    description: z.string().optional().describe('Simple description of setting'), // 设置的简单说明
    default: z.any().optional().describe('Default value'), // 默认值
    type: z.enum(['array', 'object']).optional().describe('Type of configuration'), // 配置的类型
    itemConfigs: z.union([
        z.array(SchemaUserDataConfigItem),
        z.record(z.string(), SchemaUserDataConfigItem)
    ]).optional().describe('Sub-configuration items'), // 子配置项
    render: z.object({
        ui: z.string().describe('UI type'), // UI 类型
        attributes: z.record(z.string(), z.union([z.string(), z.boolean(), z.number()])).optional().describe('UI attributes'), // UI 属性
        items: z.array(z.object({
            label: z.string().describe('Option label'), // 选项标签
            value: z.string().describe('Option value'), // 选项值
        })).optional().describe('Option list'), // 选项列表
    }).optional().describe('Render configuration'), // 渲染配置
})).describe('User data configuration item'); // 用户数据配置项

export const SchemaAssetConfig = z.object({
    displayName: z.string().optional().describe('Asset display name'), // 资源显示名称
    description: z.string().optional().describe('Asset description'), // 资源描述
    docURL: z.string().optional().describe('Document URL'), // 文档 URL
    userDataConfig: z.record(z.string(), SchemaUserDataConfigItem).optional().describe('User data configuration'), // 用户数据配置
}).describe('Asset configuration information'); // 资源配置信息

export const SchemaAssetConfigMapResult = z.record(z.string(), SchemaAssetConfig).describe('Asset configuration map, key is asset handler name, value is corresponding configuration information'); // 资源配置映射表，键为资源处理器名称，值为对应的配置信息
export type TAssetConfigMapResult = z.infer<typeof SchemaAssetConfigMapResult>;

export const SchemaAssetPropertySchema: z.ZodType<any> = z.lazy(() => z.object({
    type: z.enum(['string', 'number', 'boolean', 'object', 'array']).describe('Configuration property value type'),
    default: z.any().optional().describe('Default value'),
    title: z.string().optional().describe('Display title'),
    description: z.string().optional().describe('Property description'),
    enum: z.array(z.union([z.string(), z.number(), z.boolean()])).optional().describe('Allowed enum values'),
    enumDescriptions: z.array(z.string()).optional().describe('Display text for enum values'),
    minimum: z.number().optional().describe('Minimum number value'),
    maximum: z.number().optional().describe('Maximum number value'),
    step: z.number().optional().describe('Number input step'),
    order: z.number().optional().describe('Display order'),
    properties: z.record(z.string(), SchemaAssetPropertySchema).optional().describe('Nested object properties'),
    items: z.union([SchemaAssetPropertySchema, z.array(SchemaAssetPropertySchema)]).optional().describe('Array item schema'),
    additionalProperties: z.union([z.boolean(), SchemaAssetPropertySchema]).optional().describe('Additional object property schema'),
    required: z.array(z.string()).optional().describe('Required nested object property keys'),
    ui: z.string().optional().describe('Preferred UI control'),
    assetType: z.string().optional().describe('Allowed Cocos asset type for an asset picker'),
    valueField: z.string().optional().describe('Field used as the selected value'),
    displayFields: z.array(z.string()).optional().describe('Fields displayed by the UI control'),
    query: z.record(z.string(), z.unknown()).optional().describe('Additional UI query constraints'),
})).describe('Cocos configuration property schema for asset import properties');

export const SchemaAssetPropertySchemaResult = z.record(z.string(), SchemaAssetPropertySchema).describe('Asset import property schema map, key is property name, value follows ICocosConfigurationPropertySchema');
export type TAssetPropertySchemaResult = z.infer<typeof SchemaAssetPropertySchemaResult>;

export const SchemaAnimationGraphVariantDump = z.object({
    graphUuid: z.string().min(1).nullable().describe('UUID of the referenced AnimationGraph asset. Null clears the graph reference.'),
    clips: z.record(z.string().min(1), z.string()).describe('Animation clip override map: original clip UUID to substitute clip UUID. Empty substitute means no override.'),
    invalids: z.record(z.string().min(1), z.string()).optional().describe('Saved override entries whose original clip is not found in the current graph. These entries are returned for display only and are not saved.'),
}).describe('AnimationGraphVariant editable dump');
export const SchemaAnimationGraphVariantResult = SchemaAnimationGraphVariantDump.describe('AnimationGraphVariant editable dump result');
export const SchemaAnimationGraphVariantSaveResult = z.null().describe('AnimationGraphVariant save result');
export type TAnimationGraphVariantDump = z.infer<typeof SchemaAnimationGraphVariantDump>;
export type TAnimationGraphVariantResult = z.infer<typeof SchemaAnimationGraphVariantResult>;
export type TAnimationGraphVariantSaveResult = z.infer<typeof SchemaAnimationGraphVariantSaveResult>;
