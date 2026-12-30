const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { watchRuntime } = require('../../workflow/build-watch');

const editor = path.resolve('dist/core/scene/scene-process/service/editor.js');
let root;

beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'scene-watch-'));
    jest.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
});

function fixture() {
    const output = path.join(root, 'scene-runtime');
    const host = { writeFile: jest.fn(), onWatchStatusChange: jest.fn(), watchFile: jest.fn() };
    const build = jest.fn(async staging => {
        fs.writeFileSync(path.join(staging, 'scene.js'), String(build.mock.calls.length));
        return [editor.replace(/\\/g, '/')];
    });
    watchRuntime(host, output, build);
    return {
        build,
        emit: file => host.writeFile(file, ''),
        finish: errors => host.onWatchStatusChange({}, '\n', {}, errors),
        assetChanged: host.watchFile.mock.calls.find(([file]) => path.basename(file) === 'host.js')[1],
        version: () => fs.readFileSync(path.join(output, 'scene.js'), 'utf8'),
    };
}

test('refreshes a stale runtime on startup and tracks Rollup inputs and copied browser assets', async () => {
    const { build, emit, finish, assetChanged, version } = fixture();
    fs.mkdirSync(path.join(root, 'scene-runtime'));
    fs.writeFileSync(path.join(root, 'scene-runtime/scene.js'), 'stale');
    await finish(undefined);
    expect(build).not.toHaveBeenCalled();
    await finish(0);
    expect(version()).toBe('1');
    emit(path.resolve('dist/cli.js'));
    await finish(0);
    expect(build).toHaveBeenCalledTimes(1);
    emit(editor);
    await finish(0);
    expect(version()).toBe('2');
    await assetChanged();
    expect(version()).toBe('3');
});

test('keeps the last successful output through compiler errors and failed bundles, then recovers', async () => {
    const { build, emit, finish, version } = fixture();
    jest.spyOn(console, 'error').mockImplementation(() => {});
    await finish(0);
    emit(editor);
    await finish(1);
    expect(version()).toBe('1');
    build.mockRejectedValueOnce(new Error('bad dependency'));
    await finish(0);
    expect(build).toHaveBeenCalledTimes(2);
    expect(version()).toBe('1');
    expect(fs.readdirSync(root)).toEqual(['scene-runtime']);
    emit(path.resolve('dist/new-dependency.js'));
    await finish(0);
    expect(version()).toBe('3');
});

test('coalesces edits during a build and discards the superseded output', async () => {
    const { build, emit, finish, assetChanged, version } = fixture();
    await finish(0);
    let release;
    build.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    emit(editor);
    const running = finish(0);
    await assetChanged();
    await assetChanged();
    expect(version()).toBe('1');
    expect(build).toHaveBeenCalledTimes(2);
    release([editor]);
    await running;
    expect(version()).toBe('3');
});

test('restores the previous runtime when the directory swap fails', async () => {
    const { finish, assetChanged, version } = fixture();
    await finish(0);
    const rename = fs.renameSync;
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(fs, 'renameSync').mockImplementationOnce(rename).mockImplementationOnce(() => {
        throw new Error('destination locked');
    });
    await assetChanged();
    expect(version()).toBe('1');
    expect(fs.readdirSync(root)).toEqual(['scene-runtime']);
    await assetChanged();
    expect(version()).toBe('3');
});
