/**
 * Single-authority rotation of `.tscene` nodes. `fromEuler` and `toEuler` repeat the engine's
 * `Quat.fromEuler` / `Quat.toEuler` (cocos4 `cocos/core/math/quat.ts`) operation by operation, so the
 * results are bit-identical to what the engine computes when it loads or edits a node.
 */
export type Vec3Tuple = [number, number, number];
export type QuatTuple = [number, number, number, number];

const halfToRad = 0.5 * Math.PI / 180.0;
const r2d = 180.0 / Math.PI;
const toDegree = (a: number) => a * r2d;

/** Rotation order YZX, angles in degrees. */
export function fromEuler(x: number, y: number, z: number): QuatTuple {
    x *= halfToRad;
    y *= halfToRad;
    z *= halfToRad;
    const sx = Math.sin(x);
    const cx = Math.cos(x);
    const sy = Math.sin(y);
    const cy = Math.cos(y);
    const sz = Math.sin(z);
    const cz = Math.cos(z);
    return [
        sx * cy * cz + cx * sy * sz,
        cx * sy * cz + sx * cy * sz,
        cx * cy * sz - sx * sy * cz,
        cx * cy * cz - sx * sy * sz,
    ];
}

/** The engine's `Quat.toEuler(out, q)` without `outerZ`. */
export function toEuler([x, y, z, w]: readonly number[]): Vec3Tuple {
    let bank = 0;
    let heading = 0;
    let attitude = 0;
    const test = x * y + z * w;
    if (test > 0.499999) {
        bank = 0;
        heading = toDegree(2 * Math.atan2(x, w));
        attitude = 90;
    } else if (test < -0.499999) {
        bank = 0;
        heading = -toDegree(2 * Math.atan2(x, w));
        attitude = -90;
    } else {
        const sqx = x * x;
        const sqy = y * y;
        const sqz = z * z;
        bank = toDegree(Math.atan2(2 * x * w - 2 * y * z, 1 - 2 * sqx - 2 * sqz));
        heading = toDegree(Math.atan2(2 * y * w - 2 * x * z, 1 - 2 * sqy - 2 * sqz));
        attitude = toDegree(Math.asin(2 * test));
    }
    return [bank, heading, attitude];
}

/** Bitwise equality, distinguishing `-0` from `0`. */
export const sameNumbers = (a: readonly number[], b: readonly number[]) => a.length === b.length && a.every((value, index) => Object.is(value, b[index]));

export type RotationForm =
    | { euler: Vec3Tuple }
    | { quaternion: QuatTuple; editorEuler?: Vec3Tuple };

/**
 * The authoritative form of a node rotation, a pure function of the saved `_euler` and `_lrot`:
 * Euler mode only when the engine rebuilds `_lrot` from `_euler` bit for bit, no tolerance.
 */
export function rotationForm(euler: Vec3Tuple, quat: QuatTuple): RotationForm {
    if (sameNumbers(fromEuler(...euler), quat)) return { euler };
    return sameNumbers(toEuler(quat), euler) ? { quaternion: quat } : { quaternion: quat, editorEuler: euler };
}

/** `_euler` and `_lrot` that a rotation form compiles to. */
export function rotationFields(form: RotationForm): { euler: Vec3Tuple; quat: QuatTuple } {
    if ('euler' in form) return { euler: [...form.euler], quat: fromEuler(...form.euler) };
    return { euler: form.editorEuler ? [...form.editorEuler] : toEuler(form.quaternion), quat: [...form.quaternion] };
}
