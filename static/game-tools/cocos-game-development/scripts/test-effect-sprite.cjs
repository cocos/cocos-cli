'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { createRequire } = require('node:module');
const { compileEffect } = require('./check-effect.cjs');

const usage = 'node test-effect-sprite.cjs <cocos-cli-root> <engine-root> <local-web-game-url> [sprite.effect]';
const backdrop = [20, 40, 80];
const texels = [
    [220, 20, 20, 255], [20, 220, 20, 128],
    [20, 20, 220, 0],   [220, 200, 40, 255],
];

// Runs in a disposable browser page. All rendering goes through the game's own Sprite,
// material, sampler, batcher and camera, and the final values come from the screenshot.
async function installScene({ effectData, texels, backdrop }) {
    const cc = await System.import('cc');
    const scene = cc.director.getScene();
    const canvas = scene.getComponentInChildren(cc.Canvas);
    const camera = canvas.cameraComponent;
    if (!camera) throw new Error('The active Canvas needs a UI camera.');
    // Use unique program names to avoid reusing a compiled builtin variant from this game.
    const shader = effectData.shaders[0];
    const pass = effectData.techniques[0].passes[0];
    if (pass.program !== shader.name) throw new Error('Expected the builtin Sprite pass layout.');
    const effect = new cc.EffectAsset();
    Object.assign(effect, effectData);
    effect.name = 'sprite-effect-qa';
    pass.program = shader.name = effect.name + '|sprite-vs:vert|sprite-fs:frag';
    effect.onLoaded();

    function sprite(name, width, height, rgba, size) {
        const texture = new cc.Texture2D();
        texture.reset({ width, height, format: cc.Texture2D.PixelFormat.RGBA8888 });
        texture.setFilters(cc.Texture2D.Filter.NEAREST, cc.Texture2D.Filter.NEAREST);
        texture.uploadData(new Uint8Array(rgba));
        const frame = new cc.SpriteFrame();
        frame.texture = texture;
        frame.packable = false;
        const node = new cc.Node(name);
        node.layer = canvas.node.layer;
        node.parent = canvas.node;
        const renderer = node.addComponent(cc.Sprite);
        renderer.sizeMode = cc.Sprite.SizeMode.CUSTOM;
        renderer.spriteFrame = frame;
        node.getComponent(cc.UITransform).setContentSize(size, size);
        return renderer;
    }
    const size = 160;
    sprite('QA background', 1, 1, [...backdrop, 255], size + 32);
    const front = sprite('QA foreground', 2, 2, texels.flat(), size);
    const normal = new cc.Material();
    normal.initialize({ effectAsset: effect, defines: { USE_TEXTURE: true, IS_GRAY: false } });
    const gray = new cc.Material();
    gray.initialize({ effectAsset: effect, defines: { USE_TEXTURE: true, IS_GRAY: true } });
    const transform = front.node.getComponent(cc.UITransform);
    const element = cc.game.canvas;
    const rect = element.getBoundingClientRect();
    const positions = [[-1, 1], [1, 1], [-1, -1], [1, -1]].map(([x, y]) => {
        const world = transform.convertToWorldSpaceAR(new cc.Vec3(x * size / 4, y * size / 4));
        const screen = camera.worldToScreen(world);
        return [
            Math.floor(rect.left + screen.x * rect.width / element.width),
            Math.floor(rect.bottom - screen.y * rect.height / element.height),
        ];
    });
    window.showSpriteVariant = async (variant) => {
        front.customMaterial = variant === 'gray' ? gray : normal;
        await new Promise((ok, fail) => {
            const timeout = setTimeout(() => fail(new Error('The active game did not present a frame.')), 10000);
            cc.director.once(cc.Director.EVENT_AFTER_DRAW, () => requestAnimationFrame(() => requestAnimationFrame(() => {
                clearTimeout(timeout);
                ok();
            })));
        });
    };
    const device = cc.director.root.device;
    const api = device.gfxAPI === cc.gfx.API.WEBGL2 ? 'WebGL2' : device.gfxAPI === cc.gfx.API.WEBGL ? 'WebGL' : device.gfxAPI;
    return { positions, scene: scene.name, version: cc.VERSION, api, renderer: device.renderer };
}

function expected(texel, gray) {
    const [r, g, b, a] = texel;
    const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    return [r, g, b].map((channel, i) => Math.round(((gray ? luma : channel) * a + backdrop[i] * (255 - a)) / 255));
}

async function run(args) {
    if (args.length === 1 && args[0] === '--help') return console.log(usage);
    if (args.length < 3 || args.length > 4) throw new Error(usage);
    const [cli, engine] = args.slice(0, 2).map((arg) => path.resolve(arg));
    const url = new URL(args[2]);
    if (!['http:', 'https:'].includes(url.protocol) || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
        throw new Error('Use a locally hosted web game.');
    }
    const file = args[3] ? path.resolve(args[3]) : path.join(engine, 'editor/assets/effects/for2d/builtin-sprite.effect');
    const effectData = await compileEffect(cli, engine, file);
    const sharp = createRequire(path.join(cli, 'package.json'))('sharp');
    const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
    const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN, args: ['--disable-background-networking'] });
    try {
        const page = await browser.newPage({ viewport: { width: 800, height: 640 }, deviceScaleFactor: 1 });
        await page.goto(url.href, { waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => window.cc?.director?.getScene()?.getComponentInChildren(window.cc.Canvas), null, { timeout: 30000 });
        const context = await page.evaluate(installScene, { effectData, texels, backdrop });
        const samples = {};
        for (const variant of ['color', 'gray']) {
            await page.evaluate((variant) => window.showSpriteVariant(variant), variant);
            const { data, info } = await sharp(await page.screenshot()).removeAlpha().raw().toBuffer({ resolveWithObject: true });
            samples[variant] = context.positions.map(([x, y], i) => {
                assert.ok(x >= 0 && x < info.width && y >= 0 && y < info.height, 'Probe falls outside the screenshot');
                const index = (y * info.width + x) * info.channels;
                const actual = [...data.subarray(index, index + 3)];
                const target = expected(texels[i], variant === 'gray');
                assert.ok(actual.every((value, j) => Math.abs(value - target[j]) <= 2),
                    `${variant} texel ${i} at ${x},${y}: expected ${target}, got ${actual}`);
                return actual;
            });
        }
        console.log(JSON.stringify({ result: 'PASS', file, ...context, samples }, null, 2));
    } finally {
        await browser.close();
    }
}

run(process.argv.slice(2)).catch((error) => {
    console.error(error.message || String(error));
    process.exitCode = 1;
});
