import type { IBuildCommandOption, IBuildTaskOption } from '../builder/@types/private';

type BuildObserver = (options: Readonly<IBuildTaskOption>, templateDirname?: string) => Promise<void>;

// Launcher passes this request object unchanged to the in-process builder.
// Keep callbacks out of serializable build options and public API signatures.
const observers = new WeakMap<IBuildCommandOption, BuildObserver>();

export function withBuildObserver(options: IBuildCommandOption, observer: BuildObserver) {
    const request = { ...options };
    observers.set(request, observer);
    return request;
}

export function takeBuildObserver(request?: IBuildCommandOption) {
    if (!request) return;
    const observer = observers.get(request);
    if (observer) observers.delete(request);
    return observer;
}
