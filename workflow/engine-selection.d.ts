/** Read-only selection does not start the CLI, download components or load engine code. */
export type EngineBinding =
    | { type: 'official'; version: string }
    | { type: 'custom'; version: string; path: string };
export interface SelectionOptions {
    projectRoot?: string;
    explicitPath?: string;
    /** Defaults to the SDK containing this module. */
    cliRoot?: string;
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
    formatVersion?: 1;
    engine?: EngineBinding;
    officialLocation?: string;
    customEngines?: string[];
}
export interface ProjectSettings {
    engine?: EngineBinding;
    fallbackCli?: { version: string };
}
export interface CustomEngineOptions {
    cliRoot?: string;
    /** Expected version from the panel. Checked again before activation. */
    version?: string;
}
export type CustomEngineStatus =
    | { path: string; status: 'ready'; version: string }
    | { path: string; status: 'missing' | 'incompatible'; reason: string; version?: string };

export function locateEngine(options?: SelectionOptions): EngineLocation;
export function selectEngine(options?: SelectionOptions): EngineSelection;
export function globalEngineConfigPath(): string;
export function readProjectEngineConfig(projectRoot: string): ProjectSettings;
export function writeProjectEngineConfig(projectRoot: string, changes: {
    engine?: EngineBinding | null;
    fallbackCli?: { version: string } | null;
}): void;
export function readGlobalEngineConfig(): GlobalSettings;
export function writeGlobalEngineConfig(changes: {
    engine?: EngineBinding | null;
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
