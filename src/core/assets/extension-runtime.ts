import { AsyncLocalStorage } from 'async_hooks';
import type { AssetHookContext, AssetHookName, AssetRegistrationRegistry } from './registration';

let registry: AssetRegistrationRegistry | undefined;
const activeHook = new AsyncLocalStorage<AssetHookName>();

/** Bound once to the project session before any extension module can execute. */
export function setAssetExtensionRegistry(value: AssetRegistrationRegistry): void {
    registry = value;
}

export function invalidateAssetExtensions(reason: string): void {
    registry?.invalidate(reason);
}

export function assertAssetExtensionsCurrent(): void {
    registry?.assertCurrent();
}

export function assertAssetOperationAllowed(operation: 'start' | 'stop' | 'refresh'): void {
    const phase = activeHook.getStore();
    if (phase) {
        throw new Error(`Cannot ${operation} assets from control hook ${phase}; schedule the operation after the current phase.`);
    }
}

export async function runAssetHook(phase: AssetHookName, database?: AssetHookContext['database']): Promise<void> {
    if (registry) {
        // Cleanup must not load new extension code after an invalidation.
        if (phase === 'beforeStopDB' || phase === 'afterStopDB') {
            try { registry.assertCurrent(); } catch { return; }
        }
        await activeHook.run(phase, () => registry!.runHook(phase, database));
    }
}
