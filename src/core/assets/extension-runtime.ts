import { AsyncLocalStorage } from 'async_hooks';
import type { AssetHookContext, AssetHookName, AssetRegistrationRegistry } from './registration';

let registry: AssetRegistrationRegistry | undefined;
const activeHook = new AsyncLocalStorage<AssetHookName>();

/** Bound once to the project session before any extension module can execute. */
export function setAssetExtensionRegistry(value: AssetRegistrationRegistry): void {
    registry = value;
}

export function assertAssetOperationAllowed(operation: 'start' | 'stop' | 'refresh'): void {
    const phase = activeHook.getStore();
    if (phase) {
        throw new Error(`Cannot ${operation} assets from control hook ${phase}; schedule the operation after the current phase.`);
    }
}

export async function runAssetHook(phase: AssetHookName, database?: AssetHookContext['database']): Promise<void> {
    if (registry) {
        await activeHook.run(phase, () => registry!.runHook(phase, database));
    }
}
