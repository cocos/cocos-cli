const MAX_DETAILS_JSON = 16 * 1024;

/** JSON-safe snapshot of plain-object error details. Invalid or oversized values are discarded. */
export function toWireErrorDetails(raw: unknown): Record<string, unknown> | undefined {
    try {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
        const proto = Object.getPrototypeOf(raw);
        if (proto !== Object.prototype && proto !== null) {
            // Node may deserialize IPC messages in a different realm from the recipient.
            const ctor = Object.getOwnPropertyDescriptor(proto, 'constructor')?.value;
            if (Object.getPrototypeOf(proto) !== null || typeof ctor !== 'function' || ctor.prototype !== proto
                || Function.prototype.toString.call(ctor) !== Function.prototype.toString.call(Object)) return undefined;
        }
        const json = JSON.stringify(raw);
        if (!json || json.length > MAX_DETAILS_JSON) return undefined;
        const snapshot = JSON.parse(json);
        return snapshot && typeof snapshot === 'object' && !Array.isArray(snapshot) ? snapshot : undefined;
    } catch {
        return undefined;
    }
}
