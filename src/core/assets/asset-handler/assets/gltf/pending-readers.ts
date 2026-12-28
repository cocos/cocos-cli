/** Coalesce only concurrent requests within the same parent import. Never cache a settled result here. */
export class PendingReaders<K extends object, T> {
    private pending = new WeakMap<K, { version: string | undefined; promise: Promise<T> }>();

    public request(parent: K, version: string | undefined, load: () => Promise<T>, publish: (result: T) => void): Promise<T> {
        const current = this.pending.get(parent);
        if (current && current.version === version) return current.promise;
        const promise = load().then(result => {
            // An invalidated import may finish after its replacement. Do not republish its converter.
            if (this.pending.get(parent)?.promise === promise) publish(result);
            return result;
        }).finally(() => {
            if (this.pending.get(parent)?.promise === promise) this.pending.delete(parent);
        });
        this.pending.set(parent, { version, promise });
        return promise;
    }

    public delete(parent: K) {
        this.pending.delete(parent);
    }
}
