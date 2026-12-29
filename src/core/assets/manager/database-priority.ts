// Keep dependency order independent of the time a database finishes opening.
// Equal-priority extension databases retain their registration order.
function databasePriority(name: string): number {
    return name === 'internal' ? 99 : name === 'assets' ? 98 : 0;
}

export function compareDatabaseNames(a: string, b: string): number {
    return databasePriority(b) - databasePriority(a);
}

// A shared import queue may drain requests for several DBs in the same
// asynchronous context. Bind visibility to the resource's owning database.
const hiddenByDatabase = new WeakMap<object, Set<string>>();

export async function withDatabaseOrder<T>(
    owner: object, names: readonly string[], index: number, start: () => Promise<T>,
): Promise<T> {
    const hidden = new Set(names.slice(index + 1));
    hiddenByDatabase.set(owner, hidden);
    try {
        return await start();
    } finally {
        if (hiddenByDatabase.get(owner) === hidden) hiddenByDatabase.delete(owner);
        hidden.clear();
    }
}

export function hiddenEffectDatabases(owner: object): ReadonlySet<string> | undefined {
    return hiddenByDatabase.get(owner);
}
