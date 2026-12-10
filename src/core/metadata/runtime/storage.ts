export function installMemoryStorage(sys: any): void {
    const store = new Map<string, string>();
    const memoryStorage = {
        get length() {
            return store.size;
        },
        key(index: number) {
            return [...store.keys()][index] ?? null;
        },
        getItem(key: string) {
            return store.has(key) ? store.get(key)! : null;
        },
        setItem(key: string, value: string) {
            store.set(String(key), String(value));
        },
        removeItem(key: string) {
            store.delete(String(key));
        },
        clear() {
            store.clear();
        },
    };
    try {
        Object.defineProperty(sys, 'localStorage', {
            configurable: true,
            value: memoryStorage,
        });
    } catch {
        sys.localStorage = memoryStorage;
    }
}
