import { PROBE_VERSION } from '../constants';
import { sha256, stableJson } from '../stable-json';

export interface SemanticsProbeReport {
    probeVersion: string;
    propertyStandaloneDropsSerialization: boolean;
    visibleAloneNotSerialized: boolean;
    serializableAloneSerialized: boolean;
    formerlySerializedAsSerialized: boolean;
    typeShorthandSerialized: boolean;
    propertyFalsyZeroSkipped: boolean;
    getterForcedNotSerialized: boolean;
    componentOnlyGetsFrameUuid: boolean;
    secondComponentReturnsNull: boolean;
}

export const EXPECTED_ENGINE_SEMANTICS: SemanticsProbeReport = {
    probeVersion: PROBE_VERSION,
    propertyStandaloneDropsSerialization: true,
    visibleAloneNotSerialized: true,
    serializableAloneSerialized: true,
    formerlySerializedAsSerialized: true,
    typeShorthandSerialized: true,
    propertyFalsyZeroSkipped: true,
    getterForcedNotSerialized: true,
    componentOnlyGetsFrameUuid: true,
    secondComponentReturnsNull: true,
};

export const EXPECTED_SEMANTICS_DIGEST = sha256(stableJson(EXPECTED_ENGINE_SEMANTICS));

export function runEngineSemanticsProbe(cc: any): { report: SemanticsProbeReport; digest: string } {
    const dec = cc._decorator;
    const savedClassIds: string[] = [];

    const runIsolated = <T>(fn: () => T): T => {
        const before = new Set(Object.keys(cc.js._idToClass));
        try {
            return fn();
        } finally {
            for (const id of Object.keys(cc.js._idToClass)) {
                if (!before.has(id)) {
                    const ctor = cc.js._idToClass[id];
                    delete cc.js._idToClass[id];
                    if (ctor) {
                        const name = cc.js.getClassName(ctor);
                        if (name && cc.js._nameToClass[name] === ctor) {
                            delete cc.js._nameToClass[name];
                        }
                    }
                    savedClassIds.push(id);
                }
            }
        }
    };

    const report: SemanticsProbeReport = runIsolated(() => {
        const applyField = (decorators: any[], proto: any, key: string, initializer?: () => unknown) => {
            const desc: any = initializer ? { initializer } : {};
            for (let i = decorators.length - 1; i >= 0; i--) {
                decorators[i](proto, key, desc);
            }
        };

        const applyGetter = (decorators: any[], proto: any, key: string) => {
            const desc = { get: () => null, enumerable: false, configurable: true };
            for (let i = decorators.length - 1; i >= 0; i--) {
                decorators[i](proto, key, desc);
            }
        };

        class ProbeProps extends cc.Component {}
        applyField([dec.property, dec.visible(true)], ProbeProps.prototype, 'propPlusVisible', () => 1);
        applyField([dec.visible(true)], ProbeProps.prototype, 'visibleOnly', () => 2);
        applyField([dec.serializable], ProbeProps.prototype, 'serializableOnly', () => 3);
        applyField([dec.formerlySerializedAs('oldName')], ProbeProps.prototype, 'formerlyOnly', () => 4);
        applyField([dec.type(cc.Node)], ProbeProps.prototype, 'typeOnlyField', () => null);
        applyField([dec.property(0)], ProbeProps.prototype, 'falsyZeroField');
        applyGetter([dec.property], ProbeProps.prototype, 'getterField');
        dec.ccclass('__CocosMetadataProbeProps__')(ProbeProps);

        const values = new Set<string>((ProbeProps as any).__values__ ?? []);
        const attrs = cc.CCClass.Attr.getClassAttrs(ProbeProps);

        // Probe Component-first CID & duplicate Component rules inside a synthetic RF frame
        const rf = cc._RF ?? cc.cclegacy?._RF;
        const probeUuid = '00112233445566778899aabbccddeeff';
        rf.push({}, probeUuid, '__CocosMetadataProbeScript__');
        let componentOnlyGetsFrameUuid = false;
        let secondComponentReturnsNull = false;
        try {
            class PlainFirst {}
            dec.ccclass('__ProbePlainFirst__')(PlainFirst);
            const plainCid = cc.js._getClassId(PlainFirst, false);

            class CompFirst extends cc.Component {}
            dec.ccclass('__ProbeCompFirst__')(CompFirst);
            const compCid = cc.js._getClassId(CompFirst, false);
            componentOnlyGetsFrameUuid = plainCid === '__ProbePlainFirst__' && compCid !== '__ProbeCompFirst__' && compCid.length > 0;

            class CompSecond extends cc.Component {}
            try {
                const secondResult = dec.ccclass('__ProbeCompSecond__')(CompSecond);
                secondComponentReturnsNull = secondResult === null || !cc.js._getClassId(CompSecond, false);
            } catch {
                secondComponentReturnsNull = !cc.js._getClassId(CompSecond, false);
            }
        } finally {
            rf.pop();
        }

        return {
            probeVersion: PROBE_VERSION,
            propertyStandaloneDropsSerialization: !values.has('propPlusVisible'),
            visibleAloneNotSerialized: !values.has('visibleOnly'),
            serializableAloneSerialized: values.has('serializableOnly'),
            formerlySerializedAsSerialized: values.has('formerlyOnly'),
            typeShorthandSerialized: values.has('typeOnlyField'),
            propertyFalsyZeroSkipped: attrs['falsyZeroField$_$default'] === undefined,
            getterForcedNotSerialized: !values.has('getterField'),
            componentOnlyGetsFrameUuid,
            secondComponentReturnsNull,
        };
    });

    return { report, digest: sha256(stableJson(report)) };
}
