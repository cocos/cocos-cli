/** Read-only selection does not start the CLI, download components or load engine code. */
export type EngineBinding =
    | { type: 'official'; version: string }
    | { type: 'custom'; version: string; dirName: string };
export interface SelectionOptions {
    projectRoot?: string;
    /** Use this directory for this call, independent of the project's pinned version. */
    explicitPath?: string;
    /** Defaults to the SDK containing this module. */
    cliRoot?: string;
}
export interface ConfiguredEngine {
    source: 'project' | 'global';
    type: EngineBinding['type'];
    version: string;
    path: string;
}
export interface EngineLocation {
    path: string;
    source: 'explicit' | 'project' | 'global' | 'default';
    type?: EngineBinding['type'];
    version?: string;
    configured: boolean;
}
export interface EngineSelection {
    path: string;
    source: EngineLocation['source'];
    version: string;
    revision?: string;
    experimental: boolean;
}
export interface GlobalSettings {
    selection?: EngineBinding;
    officialLocation?: string;
    customEngines?: string[];
}
export interface ProjectSettings {
    selection?: EngineBinding;
}
export interface CustomEngineOptions {
    cliRoot?: string;
    /** Expected version from the panel. Checked again before activation. */
    version?: string;
}
export type EngineInstallationCode =
    | 'ENGINE_PATH_INVALID' | 'ENGINE_PATH_MISSING' | 'ENGINE_PATH_UNREADABLE'
    | 'ENGINE_METADATA_INVALID' | 'ENGINE_VERSION_MISMATCH' | 'ENGINE_TYPE_MISMATCH'
    | 'ENGINE_BUILD_INCOMPLETE';
export type EngineValidationCode = EngineInstallationCode | 'ENGINE_SELECTION_AMBIGUOUS' | 'ENGINE_INCOMPATIBLE' | 'CLI_POLICY_INVALID';

type ValidationStatus<Code extends EngineValidationCode> =
    | { path: string; status: 'ready'; version: string }
    | { path: string; status: 'missing' | 'incompatible'; code: Code; reason: string; file?: string; version?: string };
export type EngineInstallationStatus = ValidationStatus<EngineInstallationCode>;
export type EngineDirectoryStatus = ValidationStatus<EngineValidationCode>;
export type CustomEngineStatus = EngineDirectoryStatus;

export interface EngineDirectoryOptions extends CustomEngineOptions {
    /** Omit to detect managed official installations automatically. */
    type?: EngineBinding['type'];
}
export type EngineInstallationOptions = Omit<EngineDirectoryOptions, 'cliRoot'>;
/** Validate Engine SDK identity and installed files without reading any CLI or project policy. */
export function validateEngineInstallation(directory: string, options?: EngineInstallationOptions): EngineInstallationStatus;
/** Also require compatibility with the supplied CLI, defaulting to the CLI containing this module. */
export function validateEngineDirectory(directory: string, options?: EngineDirectoryOptions): EngineDirectoryStatus;

export interface EngineSelector {
    getDefaultEngineInstallPath: typeof getDefaultEngineInstallPath;
    getEngineInstallPath: typeof getEngineInstallPath;
    resolveConfiguredEngine(): ConfiguredEngine | undefined;
    locateEngine(options?: Pick<SelectionOptions, 'explicitPath'>): EngineLocation;
    selectEngine(options?: Pick<SelectionOptions, 'explicitPath'>): EngineSelection;
    validateEngineInstallation: typeof validateEngineInstallation;
    validateEngineDirectory(directory: string, options?: EngineInstallationOptions): EngineDirectoryStatus;
    inspectCustomEngine(directory: string, options?: { version?: string }): CustomEngineStatus;
    addCustomEngine(directory: string, options?: { version?: string }): CustomEngineStatus;
    listCustomEngines(): ReturnType<typeof listCustomEngines>;
    activateCustomEngine(directory: string, options?: { version?: string }): ReturnType<typeof activateCustomEngine>;
    removeCustomEngine: typeof removeCustomEngine;
}
export function createEngineSelector(options?: Pick<SelectionOptions, 'cliRoot' | 'projectRoot'>): EngineSelector;

/** Read only the project and machine bindings, without inspecting installations or applying CLI defaults. */
export function resolveConfiguredEngine(options?: Pick<SelectionOptions, 'projectRoot'>): ConfiguredEngine | undefined;
export function locateEngine(options?: SelectionOptions): EngineLocation;
export function selectEngine(options?: SelectionOptions): EngineSelection;
export function globalEngineConfigPath(): string;
/** Official engine directory before applying officialLocation. Honors COCOS_ENGINE_STORE. */
export function getDefaultEngineInstallPath(): string;
/** Effective official engine directory, including engines but excluding the version subdirectory. */
export function getEngineInstallPath(): string;
export function readProjectEngineConfig(projectRoot: string): ProjectSettings;
export function writeProjectEngineConfig(projectRoot: string, changes: {
    selection?: EngineBinding | null;
}): void;
export function readGlobalEngineConfig(): GlobalSettings;
export function writeGlobalEngineConfig(changes: {
    selection?: EngineBinding | null;
    officialLocation?: string | null;
    customEngines?: string[];
}): void;
export function inspectCustomEngine(directory: string, options?: CustomEngineOptions): CustomEngineStatus;
export function addCustomEngine(directory: string, options?: CustomEngineOptions): CustomEngineStatus;
export function listCustomEngines(options?: { projectRoot?: string; cliRoot?: string }): Array<CustomEngineStatus & { selected: boolean }>;
export function activateCustomEngine(directory: string, options?: CustomEngineOptions & { projectRoot?: string }): Extract<EngineBinding, { type: 'custom' }>;
/** Removes only the registration unless the host supplies a confirmed native trash operation. */
export function removeCustomEngine(directory: string, options?: {
    trashItem?: (directory: string) => Promise<void> | void;
}): Promise<void>;
