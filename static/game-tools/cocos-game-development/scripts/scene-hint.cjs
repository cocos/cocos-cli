'use strict';

const { closeSync, lstatSync, openSync, readdirSync, readSync } = require('node:fs');
const path = require('node:path');
const { projectSceneFormat, readToolProfile, statIfPresent } = require('./engine-selection.cjs');

const NAME = /^[\p{L}\p{N}_ .-]{1,60}$/u;
const PATH = /^[\p{L}\p{N}_ ./-]{1,140}$/u;
const TEXT_SEGMENT = /^[\p{L}\p{N}_ .-]+(?:~[A-Za-z0-9_-]+)?$/u;
const DIGITS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const AMBIGUOUS = Symbol('ambiguous');
const MULTILINE_FLOW = Symbol('multiline-flow');
const BLOCK_SCALAR = Symbol('block-scalar');

const NODE_FIELDS = new Set([
    'name', 'active', 'layer', 'position', 'rotation', 'euler', 'scale',
    'lpos', 'lrot', 'lscale', 'mobility', 'id', 'parentId', '_id', 'instance',
    'globals', 'autoReleaseAssets', '-Components', '$fields', '$editorExtras',
    '$asset', '$raw', '$instance',
]);

const KNOWN_BUILTIN_COMPONENTS = new Set([
    'Camera', 'MeshRenderer', 'SkinnedMeshRenderer', 'BatchedSkinningModelComponent',
    'Sprite', 'SpriteRenderer', 'Label', 'LabelOutline', 'LabelShadow', 'RichText',
    'UITransform', 'UIOpacity', 'UIMeshRenderer', 'UICoordinateTracker', 'UISkew',
    'UIRenderer', 'UIStaticBatch', 'Sorting', 'Sorting2D',
    'Canvas', 'Button', 'Widget', 'Layout', 'Mask', 'Graphics',
    'ScrollView', 'ScrollBar', 'PageView', 'PageViewIndicator', 'EditBox',
    'Toggle', 'ToggleContainer', 'Slider', 'ProgressBar', 'BlockInputEvents',
    'SafeArea', 'RenderRoot2D', 'SubContextView', 'WXSubContextView',
    'Light', 'DirectionalLight', 'SphereLight', 'SpotLight', 'RangedDirectionalLight',
    'PointLight', 'ReflectionProbe', 'LightProbeGroup',
    'AudioSource', 'Animation', 'SkeletalAnimation', 'ParticleSystem', 'ParticleSystem2D',
    'MotionStreak', 'TiledMap', 'TiledLayer', 'TiledObjectGroup', 'TiledTile',
    'VideoPlayer', 'WebView', 'Terrain', 'Billboard', 'Line', 'LODGroup',
    'RigidBody', 'RigidBody2D', 'Collider', 'BoxCollider', 'SphereCollider',
    'CapsuleCollider', 'CylinderCollider', 'ConeCollider', 'MeshCollider',
    'PlaneCollider', 'SimplexCollider', 'TerrainCollider', 'Collider2D',
    'BoxCollider2D', 'CircleCollider2D', 'PolygonCollider2D', 'ConstantForce',
    'CharacterController', 'BoxCharacterController', 'CapsuleCharacterController',
    'HingeConstraint', 'PointToPointConstraint', 'FixedConstraint', 'ConfigurableConstraint',
    'Joint2D', 'DistanceJoint2D', 'FixedJoint2D', 'HingeJoint2D', 'MouseJoint2D',
    'RelativeJoint2D', 'SliderJoint2D', 'SpringJoint2D', 'WheelJoint2D',
    'BuiltinPipelineSettings', 'PostProcess', 'BlitScreen', 'Bloom', 'ColorGrading',
    'FSR', 'FXAA', 'HBAO', 'TAA', 'MissingScript', 'Skeleton', 'ArmatureDisplay',
]);

function loadBuiltinComponents(project) {
    const names = new Set(KNOWN_BUILTIN_COMPONENTS);
    const cliCandidates = [path.resolve(__dirname, '../../../..')];
    try {
        const profile = readToolProfile(project);
        if (typeof profile?.sdk === 'string' && profile.sdk) cliCandidates.push(profile.sdk);
    } catch { /* ignore */ }
    for (const cliRoot of cliCandidates) {
        const metaEntry = path.join(cliRoot, 'dist/core/metadata/index.js');
        if (!statIfPresent(metaEntry)?.isFile()) continue;
        try {
            const { loadBuiltinManifestSync, resolveEngineIdentity } = require(metaEntry);
            if (typeof resolveEngineIdentity !== 'function' || typeof loadBuiltinManifestSync !== 'function') continue;
            const resolved = resolveEngineIdentity({ projectPath: project });
            const loaded = loadBuiltinManifestSync(resolved);
            if (!loaded?.manifest?.classes) continue;
            for (const cid of Object.keys(loaded.manifest.classes)) {
                names.add(cid);
                const short = cid.replace(/^(?:cc|sp|dragonBones)\./, '');
                if (short && short !== cid) names.add(short);
            }
            break;
        } catch {
            // Fall through to static floor if engine identity or manifest is unavailable.
        }
    }
    return names;
}

function isBuiltinComponent(typeKey, builtinNames = KNOWN_BUILTIN_COMPONENTS) {
    return typeKey.startsWith('cc.') || typeKey.startsWith('sp.')
        || typeKey.startsWith('dragonBones.') || builtinNames.has(typeKey);
}

function validTextPath(value) {
    return typeof value === 'string' && value.length >= 1 && value.length <= 140
        && value.split('/').every(segment => TEXT_SEGMENT.test(segment));
}

function stripAnchor(value) {
    if (typeof value !== 'string') return value;
    if (/^&[^\s,[\]{}]+$/.test(value)) return '';
    return value.replace(/^&[^\s,[\]{}]+\s+/, '').trim();
}

function unquote(value) {
    if (typeof value !== 'string') return undefined;
    return stripAnchor(value).replace(/^(['"])(.*)\1$/, '$2');
}

function isFalseOrUnresolved(value) {
    if (value === undefined) return false;
    if (typeof value !== 'string') return true;
    const stripped = stripAnchor(value);
    return /^false$/i.test(stripped) || stripped.startsWith('*') || stripped.startsWith('&');
}

function flowDelta(text) {
    let delta = 0;
    for (const token of text.matchAll(/"(?:[^"\\]|\\.)*"|'[^']*'|[{}[\]]/g)) {
        const symbol = token[0];
        if (symbol === '{' || symbol === '[') delta++;
        else if (symbol === '}' || symbol === ']') delta--;
    }
    return delta;
}

function smallText(filename, limit) {
    const fd = openSync(filename, 'r');
    try {
        const buffer = Buffer.alloc(limit + 1);
        let length = 0;
        let step;
        while (length < buffer.length && (step = readSync(fd, buffer, length, buffer.length - length)) > 0) length += step;
        if (length > limit) throw new RangeError('size limit');
        return buffer.subarray(0, length).toString('utf8').replace(/^\uFEFF/, '');
    } finally {
        closeSync(fd);
    }
}

function smallJson(filename, limit) {
    return JSON.parse(smallText(filename, limit));
}

function componentIds(uuid, compressedOnly = false) {
    if (typeof uuid !== 'string') throw new TypeError('invalid UUID');
    const code = uuid.replace(/^urn:uuid:/i, '').replace(/[{}-]/g, '').toLowerCase();
    if (!/^[a-f0-9]{32}$/.test(code)) throw new TypeError('invalid UUID');
    const compress = prefix => {
        let packed = code.slice(0, prefix);
        for (let offset = prefix; offset < 32; offset += 3) {
            const bits = Number.parseInt(code.slice(offset, offset + 3), 16);
            packed += DIGITS[bits >> 6] + DIGITS[bits & 63];
        }
        return packed;
    };
    if (compressedOnly) return [compress(5)];
    const normal = `${code.slice(0, 8)}-${code.slice(8, 12)}-${code.slice(12, 16)}-${code.slice(16, 20)}-${code.slice(20)}`;
    return [normal, compress(2), compress(5)];
}

// Strip comments and mask string/template literal contents (including nested `${...}`
// template literals) with spaces while preserving 1-to-1 length and newlines.
function lexTsSource(source) {
    const clean = [];
    const code = [];
    const pushBoth = ch => { clean.push(ch); code.push(ch); };
    const pushMasked = (rawCh, cleanCh = rawCh) => {
        clean.push(cleanCh);
        code.push(rawCh === '\r' || rawCh === '\n' ? rawCh : ' ');
    };
    function regexAllowed() {
        const before = clean.slice(-256).join('').trimEnd();
        return !before || /[([{,;=:!&|?+\-*%~^<>]$/.test(before)
            || /\b(?:return|typeof|case|throw|in|of|delete|void|else|do)$/.test(before);
    }
    function scanRegex(start) {
        let i = start + 1;
        let inClass = false;
        pushMasked('/', ' ');
        while (i < source.length && source[i] !== '\r' && source[i] !== '\n') {
            const ch = source[i];
            pushMasked(ch, ' ');
            i++;
            if (ch === '\\' && i < source.length && source[i] !== '\r' && source[i] !== '\n') {
                pushMasked(source[i], ' ');
                i++;
            } else if (ch === '[') {
                inClass = true;
            } else if (ch === ']') {
                inClass = false;
            } else if (ch === '/' && !inClass) {
                break;
            }
        }
        return i;
    }
    function scanString(start, quote) {
        pushBoth(source[start]);
        let i = start + 1;
        while (i < source.length) {
            const ch = source[i];
            if (ch === '\r' || ch === '\n') return i;
            if (ch === '\\' && i + 1 < source.length) {
                pushMasked(ch);
                pushMasked(source[i + 1]);
                i += 2;
                continue;
            }
            if (ch === quote) {
                pushBoth(ch);
                return i + 1;
            }
            pushMasked(ch);
            i++;
        }
        return i;
    }
    function scanTemplate(start) {
        pushBoth('`');
        let i = start + 1;
        while (i < source.length) {
            const ch = source[i];
            if (ch === '\\' && i + 1 < source.length) {
                pushMasked(ch);
                pushMasked(source[i + 1]);
                i += 2;
                continue;
            }
            if (ch === '`') {
                pushBoth('`');
                return i + 1;
            }
            if (ch === '$' && source[i + 1] === '{') {
                pushMasked('$');
                pushMasked('{');
                i += 2;
                let braceDepth = 1;
                while (i < source.length && braceDepth > 0) {
                    const inner = source[i];
                    if (inner === '"' || inner === "'") {
                        i = scanString(i, inner);
                        continue;
                    }
                    if (inner === '`') {
                        i = scanTemplate(i);
                        continue;
                    }
                    if (inner === '/' && source[i + 1] === '/') {
                        while (i < source.length && source[i] !== '\r' && source[i] !== '\n') {
                            pushMasked(source[i], ' ');
                            i++;
                        }
                        continue;
                    }
                    if (inner === '/' && source[i + 1] === '*') {
                        pushMasked('/', ' ');
                        pushMasked('*', ' ');
                        i += 2;
                        while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) {
                            pushMasked(source[i], source[i] === '\r' || source[i] === '\n' ? source[i] : ' ');
                            i++;
                        }
                        if (i + 1 < source.length) {
                            pushMasked('*', ' ');
                            pushMasked('/', ' ');
                            i += 2;
                        }
                        continue;
                    }
                    if (inner === '/' && regexAllowed()) {
                        i = scanRegex(i);
                        continue;
                    }
                    if (inner === '{') braceDepth++;
                    else if (inner === '}') braceDepth--;
                    pushMasked(inner);
                    i++;
                }
                continue;
            }
            pushMasked(ch);
            i++;
        }
        return i;
    }
    let i = 0;
    while (i < source.length) {
        const ch = source[i];
        if (ch === '"' || ch === "'") {
            i = scanString(i, ch);
            continue;
        }
        if (ch === '`') {
            i = scanTemplate(i);
            continue;
        }
        if (ch === '/' && source[i + 1] === '/') {
            while (i < source.length && source[i] !== '\r' && source[i] !== '\n') {
                clean.push(' ');
                code.push(' ');
                i++;
            }
            continue;
        }
        if (ch === '/' && source[i + 1] === '*') {
            clean.push(' ', ' ');
            code.push(' ', ' ');
            i += 2;
            while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) {
                const c = source[i] === '\r' || source[i] === '\n' ? source[i] : ' ';
                clean.push(c);
                code.push(c);
                i++;
            }
            if (i + 1 < source.length) {
                clean.push(' ', ' ');
                code.push(' ', ' ');
                i += 2;
            }
            continue;
        }
        if (ch === '/' && regexAllowed()) {
            i = scanRegex(i);
            continue;
        }
        pushBoth(ch);
        i++;
    }
    return { clean: clean.join(''), code: code.join('') };
}

function skipBalanced(text, start, open = '(', close = ')') {
    let depth = 0;
    for (let i = start; i < text.length; i++) {
        const ch = text[i];
        if (ch === '"' || ch === "'" || ch === '`') {
            i++;
            while (i < text.length && text[i] !== ch) {
                if (text[i] === '\\') i++;
                i++;
            }
            continue;
        }
        if (ch === open) depth++;
        else if (ch === close && !(close === '>' && text[i - 1] === '=')) {
            depth--;
            if (depth === 0) return i + 1;
        }
    }
    return -1;
}

function ccComponentImports(code, clean) {
    let importedWrongComponent = false;
    const importRe = /\bimport\s+([\s\S]*?)\s+from\s+['"]([^'"]+)['"]/g;
    for (const m of clean.matchAll(importRe)) {
        const [, clause, specifier] = m;
        const brace = /\{([\s\S]*?)\}/.exec(clause);
        if (brace) {
            for (const part of brace[1].split(',')) {
                const trimmed = part.trim();
                if (!trimmed) continue;
                const aliasMatch = /^([A-Za-z_$][\w$]*)\s+as\s+Component$/.exec(trimmed);
                if (specifier === 'cc') {
                    if (aliasMatch && aliasMatch[1] !== 'Component') importedWrongComponent = true;
                } else if (/^Component$/.test(trimmed) || aliasMatch) {
                    importedWrongComponent = true;
                }
            }
        }
        if (specifier !== 'cc' && /^\s*Component\b/.test(clause)) importedWrongComponent = true;
    }
    const localComponentDecl = /\b(?:const|let|var|function|class|interface|type)\s+Component\b/.test(code);
    const destructuredComponent = [...code.matchAll(/\b(?:const|let|var)\s*\{([^}]*)\}\s*=\s*([\w$.]+)?/g)]
        .some(([, names, from]) => /(?:^|,)\s*(?:[\w$]+\s*:\s*)?Component\s*(?:=|,|$)/.test(names)
            && (from !== 'cc' || /:\s*Component\b/.test(names)));
    return {
        isCcComponentBase(baseName) {
            if (baseName === 'Component') return !localComponentDecl && !destructuredComponent && !importedWrongComponent;
            if (baseName === 'cc.Component') return true;
            return false;
        },
    };
}

function analyzeTsScript(source, filename) {
    const { clean, code } = lexTsSource(source);
    const stem = path.basename(filename, path.extname(filename));
    const { isCcComponentBase } = ccComponentImports(code, clean);
    let componentName = null;
    let componentSlotUsed = false;
    let slotTainted = false;
    const poisonNames = new Set();
    // Collect aliased ccclass identifiers (e.g. `const { ccclass: register } = _decorator`,
    // `import { ccclass as reg } from ...`, `const reg = d.ccclass`).
    const ccclassAliases = new Set();
    for (const m of clean.matchAll(/\bccclass\s*(?::|\bas\b)\s*([A-Za-z_$][\w$]*)/g)) {
        ccclassAliases.add(m[1]);
    }
    for (const m of code.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:[A-Za-z_$][\w$]*\.)*ccclass\b/g)) {
        ccclassAliases.add(m[1]);
    }
    const pattern = /(?<![\w$.])@((?:[A-Za-z_$][\w$]*\.)*)([A-Za-z_$][\w$]*)\b/g;
    for (const match of code.matchAll(pattern)) {
        const prefix = match[1] || '';
        const decName = match[2];
        const isDirectCcclass = decName === 'ccclass' && (prefix === '' || prefix === '_decorator.' || prefix === 'cc._decorator.');
        const isAliasedCcclass = !isDirectCcclass
            && (decName === 'ccclass' || (prefix === '' && ccclassAliases.has(decName)));
        if (!isDirectCcclass && !isAliasedCcclass) continue;
        let pos = match.index + match[0].length;
        while (pos < code.length && /\s/.test(code[pos])) pos++;
        let ccclassArg = 'bare';
        if (code[pos] === '(') {
            const end = skipBalanced(clean, pos);
            if (end < 0) continue;
            const raw = clean.slice(pos + 1, end - 1).trim();
            if (raw === '') {
                ccclassArg = 'bare';
            } else {
                const str = /^(['"])([^'"\r\n]+)\1\s*,?$/.exec(raw);
                if (!str) {
                    slotTainted = true;
                    continue;
                }
                ccclassArg = str[2];
            }
            pos = end;
        }
        // Skip stacked decorators (supporting parentheses inside quoted strings).
        let decoratorError = false;
        while (pos < code.length) {
            while (pos < code.length && /\s/.test(code[pos])) pos++;
            if (code[pos] !== '@') break;
            pos++;
            const idMatch = /^[A-Za-z_$][\w$.]*/.exec(code.slice(pos));
            if (!idMatch) { decoratorError = true; break; }
            pos += idMatch[0].length;
            while (pos < code.length && /\s/.test(code[pos])) pos++;
            if (code[pos] === '(') {
                const end = skipBalanced(clean, pos);
                if (end < 0) { decoratorError = true; break; }
                pos = end;
            }
        }
        if (decoratorError) { slotTainted = true; continue; }
        const headMatch = /^(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\b(?:\s+(?!extends\b|implements\b)([A-Za-z_$][\w$]*))?/.exec(code.slice(pos));
        if (!headMatch) continue;
        const localName = headMatch[1] || '';
        pos += headMatch[0].length;
        while (pos < code.length && /\s/.test(code[pos])) pos++;
        if (code[pos] === '<') {
            const end = skipBalanced(clean, pos, '<', '>');
            if (end < 0) { slotTainted = true; continue; }
            pos = end;
        }
        const extendsMatch = /^\s*extends\s+([A-Za-z_$][\w$.]*)/.exec(code.slice(pos));
        const baseName = extendsMatch ? extendsMatch[1] : '';
        if (isAliasedCcclass) {
            // Aliased ccclass binding: do not guess, poison its name(s) and taint slot.
            slotTainted = true;
            if (ccclassArg === 'bare') {
                if (localName) poisonNames.add(localName);
                if (stem) poisonNames.add(stem);
            } else {
                poisonNames.add(ccclassArg);
            }
            continue;
        }
        if (isCcComponentBase(baseName)) {
            const name = ccclassArg === 'bare' ? stem : ccclassArg;
            if (!localName) {
                if (name) poisonNames.add(name);
                slotTainted = true;
                continue;
            }
            if (componentSlotUsed || slotTainted) {
                if (name) poisonNames.add(name);
                continue;
            }
            componentSlotUsed = true;
            componentName = name;
        } else if (baseName) {
            // Unprovable custom superclass (or locally declared Component): may or may not
            // extend cc.Component at runtime, so taint slot and poison names.
            slotTainted = true;
            if (ccclassArg === 'bare') {
                if (localName) poisonNames.add(localName);
                if (stem) poisonNames.add(stem);
            } else {
                poisonNames.add(ccclassArg);
            }
        } else {
            // Plain @ccclass data class: never consumes the module component slot
            // or binds .meta CID, and poisons byName to prevent ambiguous hints.
            const name = ccclassArg === 'bare' ? localName : ccclassArg;
            if (name) poisonNames.add(name);
        }
    }
    return { componentName, hasComponent: componentSlotUsed, poisonNames };
}

// Startup can run without an SDK or YAML package. Read only the three levels
// used by a mount (node, component, enabled), skipping deeper property data.
function sceneFields(source) {
    const root = new Map();
    const stack = [{ indent: -1, fields: root }];
    let flowDepth = 0;
    function add(fields, pair, depth) {
        const colon = pair.indexOf(':');
        if (colon < 1 || depth > 3) return;
        const key = pair.slice(0, colon).trim().replace(/^(['"])(.*)\1$/, '$2');
        const value = stripAnchor(pair.slice(colon + 1).trim());
        if (fields.has(key)) throw new SyntaxError('ambiguous field');
        if (value && (value.startsWith('{') || value.startsWith('['))) {
            const delta = flowDelta(value);
            if (delta < 0) throw new SyntaxError('unmatched flow delimiter');
            if (delta > 0) {
                flowDepth = delta;
                fields.set(key, MULTILINE_FLOW);
                return;
            }
        }
        if (value && !value.startsWith('{')) {
            fields.set(key, value);
            return;
        }
        const child = new Map();
        fields.set(key, child);
        if (!value) return child;
        // Split only top-level pairs in a single-line flow map.
        let nesting = 0;
        let start = 1;
        for (const token of value.matchAll(/"(?:[^"\\]|\\.)*"|'[^']*'|[{}[\],]/g)) {
            const symbol = token[0];
            if (symbol === '{' || symbol === '[') nesting++;
            if (nesting === 1 && (symbol === ',' || symbol === '}')) {
                add(child, value.slice(start, token.index).trim(), depth + 1);
                start = token.index + 1;
            }
            if (symbol === '}' || symbol === ']') nesting--;
        }
        if (nesting !== 0) throw new SyntaxError('incomplete flow map');
    }
    let blockIndent = -1;
    for (const line of source.split(/\r?\n/)) {
        const trimmed = line.trimStart();
        if (!trimmed) continue;
        const indent = line.length - trimmed.length;
        if (blockIndent >= 0) {
            if (indent > blockIndent) continue;
            blockIndent = -1;
        }
        if (trimmed.startsWith('#')) continue;
        const pair = trimmed.replace(/("(?:[^"\\]|\\.)*"|'[^']*')|\s#.*/g, '$1');
        if (flowDepth > 0) {
            flowDepth += flowDelta(pair);
            if (flowDepth < 0) throw new SyntaxError('unmatched flow delimiter');
            continue;
        }
        if (trimmed.startsWith('- ')) continue;
        while (stack.at(-1).indent >= indent) stack.pop();
        const colon = pair.indexOf(':');
        const rawVal = colon >= 1 ? stripAnchor(pair.slice(colon + 1).trim()) : '';
        if (/^[|>](?:[1-9][+-]?|[+-][1-9]?)?$/.test(rawVal)) {
            if (colon >= 1 && stack.length <= 3) {
                const key = pair.slice(0, colon).trim().replace(/^(['"])(.*)\1$/, '$2');
                const parent = stack.at(-1).fields;
                if (parent.has(key)) throw new SyntaxError('ambiguous field');
                parent.set(key, BLOCK_SCALAR);
            }
            blockIndent = indent;
            continue;
        }
        const fields = add(stack.at(-1).fields, pair, stack.length);
        if (fields) stack.push({ indent, fields });
    }
    if (flowDepth !== 0) throw new SyntaxError('incomplete flow collection');
    return root;
}

function textBinding(scene, { byCid, byName, builtinNames }) {
    const nodes = sceneFields(smallText(scene, 1024 * 1024));
    if (unquote(nodes.get('format')) !== 'tscene') return;
    if (nodes.has('$types') && !(nodes.get('$types') instanceof Map)) return;
    const types = nodes.get('$types') instanceof Map ? nodes.get('$types') : null;
    const root = unquote(nodes.get('.')?.get('name')) ?? path.basename(scene, path.extname(scene));
    function inactive(address) {
        let cur = address.replace(/^\+/, '');
        for (;;) {
            const active = (nodes.get(cur) ?? nodes.get('+' + cur))?.get('active');
            if (isFalseOrUnresolved(active)) return true;
            const slash = cur.lastIndexOf('/');
            if (slash < 0) return false;
            cur = cur.slice(0, slash);
        }
    }
    if (inactive('.')) return;
    let match;
    for (const [address, fields] of nodes) {
        if (address.startsWith('$') || address.startsWith('-')) continue;
        if (fields === MULTILINE_FLOW) return;
        if (typeof fields === 'string' && fields.startsWith('*')) return;
        if (!(fields instanceof Map)) continue;
        const clean = address.replace(/^\+/, '');
        if (clean.length > 140) return;
        if (inactive(clean)) continue;
        if (fields.has('instance')) return;
        for (const [key, properties] of fields) {
            if (NODE_FIELDS.has(key) || key.startsWith('$') || key.startsWith('-')) continue;
            const typeKey = key.replace(/^\+/, '').split('~')[0];
            let script;
            if (types?.has(typeKey)) {
                const pinned = unquote(types.get(typeKey));
                if (!pinned || pinned.startsWith('*') || pinned.startsWith('&')) return;
                script = byCid.get(pinned);
                if (!script) {
                    if (!pinned.startsWith('cc.') && (properties === MULTILINE_FLOW
                        || (properties instanceof Map && !isFalseOrUnresolved(properties.get('enabled'))))) return;
                    continue;
                }
            } else {
                // Follow decode.ts resolveClassId: check built-ins before user scripts by name.
                if (isBuiltinComponent(typeKey, builtinNames)) continue;
                script = byCid.get(typeKey) ?? byName.get(typeKey);
                if (script === AMBIGUOUS) return;
                if (!script) {
                    if (properties === MULTILINE_FLOW
                        || (typeof properties === 'string' && properties.startsWith('*'))
                        || (properties instanceof Map && !isFalseOrUnresolved(properties.get('enabled')))) return;
                    continue;
                }
            }
            if (!(properties instanceof Map)) return;
            if (isFalseOrUnresolved(properties.get('enabled'))) continue;
            if (match) return;
            match = { script, location: address, root };
        }
    }
    return match;
}

function singleBinding(project) {
    const text = projectSceneFormat(project) === 'text';
    const extension = text ? '.tscene' : '.scene';
    const assets = path.join(project, 'assets');
    if (lstatSync(assets).isSymbolicLink()) return;
    const folders = [assets];
    const scenes = [];
    const tsFiles = [];
    const tsMetas = [];
    const byCid = new Map();
    const byName = new Map();
    let found = 0;
    while (folders.length) {
        const directory = folders.pop();
        for (const entry of readdirSync(directory, { withFileTypes: true })) {
            if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
            if (++found > 128 || entry.isSymbolicLink()) return;
            const filename = path.join(directory, entry.name);
            if (entry.isDirectory()) {
                folders.push(filename);
            } else if (entry.isFile() && entry.name.toLowerCase().endsWith(extension)) {
                scenes.push(filename);
                if (scenes.length > 1) return;
            } else if (entry.isFile() && entry.name.endsWith('.ts.meta')) {
                tsMetas.push(filename);
            } else if (text && entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) {
                tsFiles.push(filename);
            }
        }
    }
    if (scenes.length !== 1 || (!tsFiles.length && !tsMetas.length)) return;
    const registeredScripts = new Set();
    for (const filename of tsFiles) {
        const { componentName, hasComponent, poisonNames } = analyzeTsScript(smallText(filename, 1024 * 1024), filename);
        for (const name of poisonNames) byName.set(name, AMBIGUOUS);
        if (!hasComponent || !componentName) continue;
        registeredScripts.add(filename);
        if (byName.has(componentName) && byName.get(componentName) !== filename) byName.set(componentName, AMBIGUOUS);
        else byName.set(componentName, filename);
    }
    for (const filename of tsMetas) {
        const script = filename.slice(0, -5);
        if (!statIfPresent(script)?.isFile() || lstatSync(script).isSymbolicLink()) continue;
        if (text && !registeredScripts.has(script)) continue;
        const meta = smallJson(filename, 16384);
        if (meta?.importer !== 'typescript' || meta.userData?.isPlugin === true) continue;
        for (const id of componentIds(meta.uuid, text)) {
            if (byCid.has(id)) return;
            byCid.set(id, script);
        }
    }
    if (!byCid.size && !byName.size) return;
    const builtinNames = text ? loadBuiltinComponents(project) : KNOWN_BUILTIN_COMPONENTS;
    const match = text ? textBinding(scenes[0], { byCid, byName, builtinNames }) : jsonBinding(scenes[0], byCid);
    if (match) {
        const relative = filename => path.relative(project, filename).split(path.sep).join('/');
        const scenePath = relative(scenes[0]);
        const scriptPath = relative(match.script);
        if (text && NAME.test(match.root) && PATH.test(scenePath) && PATH.test(scriptPath)
            && validTextPath(match.location.replace(/^\+/, ''))) {
            return `场景 ${scenePath}（${match.root}）已挂载 ${scriptPath}，YAML 键 ${match.location}。`;
        }
        if (!text && [scenePath, scriptPath, match.location].every(value => PATH.test(value) && !value.includes('\n'))) {
            return `场景 ${scenePath} 已挂载 ${scriptPath}，节点 ${match.location}。`;
        }
    }
}

function jsonBinding(scene, scripts) {
    const rows = smallJson(scene, 1024 * 1024);
    if (!Array.isArray(rows) || rows[0]?.__type__ !== 'cc.SceneAsset') return;
    function index(ref) {
        const value = ref?.__id__;
        if (!Number.isInteger(value) || value < 0 || value >= rows.length) throw new RangeError('invalid scene reference');
        return value;
    }
    const root = index(rows[0].scene);
    if (rows[root]?.__type__ !== 'cc.Scene') return;
    const pending = [[root, '']];
    const visited = new Set();
    let match;
    while (pending.length) {
        const [slot, parent] = pending.pop();
        if (visited.has(slot)) return;
        visited.add(slot);
        const node = rows[slot];
        if (node._active === false) continue;
        if (typeof node._name !== 'string' || !NAME.test(node._name) || node._name.includes('\n')) return;
        const location = parent ? `${parent}/${node._name}` : node._name;
        for (const ref of node._components || []) {
            const component = rows[index(ref)];
            const script = scripts.get(component.__type__);
            if (script && component._enabled !== false && index(component.node) === slot) {
                if (match) return;
                match = { script, location };
            }
        }
        for (const child of node._children || []) pending.push([index(child), location]);
    }
    return match;
}

function sceneHint(project) {
    try {
        return singleBinding(project);
    } catch (error) {
        if (error.code || error instanceof TypeError || error instanceof RangeError || error instanceof SyntaxError) return undefined;
        throw error;
    }
}

module.exports = { sceneHint };
