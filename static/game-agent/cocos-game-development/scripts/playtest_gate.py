#!/usr/bin/env python3
"""Run the browser playtest and check that its evidence matches the current game files."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile


ACTIONS = {'visual', 'move', 'jump', 'fire'}
REQUIRED_IMAGES = {'ready', 'move', 'jump', 'fire'}
PNG = b'\x89PNG\r\n\x1a\n'


def game_fingerprint(project):
    digest = hashlib.sha256()

    def add(path, ancestors):
        parts = path.relative_to(project).parts
        if path.name in ('.DS_Store', '.gitkeep') or '.git' in parts:
            return
        identity = os.fsencode('/'.join(parts)) + b'\0'
        if path.is_symlink():
            link = hashlib.sha256(os.fsencode(os.readlink(path))).digest()
            digest.update(b'L' + identity + link)
        if path.is_dir():
            resolved = path.resolve()
            if resolved not in ancestors:
                for child in sorted(path.iterdir()):
                    add(child, ancestors | {resolved})
        elif path.is_file():
            hasher = hashlib.sha256()
            with path.open('rb') as stream:
                for part in iter(lambda: stream.read(1024 * 1024), b''):
                    hasher.update(part)
            digest.update(b'F' + identity + hasher.digest())

    for name in ('assets', 'settings', 'build-templates', 'package.json', 'tsconfig.json', 'profiles', 'extensions',
                 'preview-template', 'project.json', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock',
                 'node_modules/.package-lock.json'):
        add(project / name, {project})
    return digest.hexdigest()


def read_json(path):
    if path.stat().st_size > 4_000_000:
        raise ValueError(f'playtest JSON exceeds 4 MB: {path.name}')
    return json.loads(path.read_text(encoding='utf-8-sig'))


def evidence(report_path):
    folder = report_path.parent
    if report_path.is_symlink():
        raise ValueError('验收报告不能指向其他路径')
    data = read_json(report_path)
    if not isinstance(data, dict) or data.get('schemaVersion') != 1 or data.get('status') != 'PASS':
        raise ValueError('浏览器验收未通过，请查看 report.json')
    checks = data.get('checks')
    if not isinstance(checks, list) or any(not isinstance(item, dict) for item in checks):
        raise ValueError('验收报告缺少检查结果')
    ids = [item.get('id') for item in checks]
    if len(ids) != len(ACTIONS) or set(ids) != ACTIONS or any(item.get('status') != 'PASS' for item in checks):
        raise ValueError('画面、移动、跳跃和射击必须全部通过')
    if data.get('errors') != [] or not data.get('inputs') or not data.get('url'):
        raise ValueError('报告需要实际预览、输入记录和无异常的运行结果')
    artifacts = data.get('artifacts')
    if not isinstance(artifacts, dict) or not REQUIRED_IMAGES.issubset(artifacts):
        raise ValueError('报告缺少四个关键画面')
    hashes = {'report.json': hashlib.sha256(report_path.read_bytes()).hexdigest()}
    for key in sorted(REQUIRED_IMAGES):
        image = artifacts[key]
        if not isinstance(image, str) or Path(image).name != image or not image.endswith('.png'):
            raise ValueError(f'截图路径异常: {key}')
        path = folder / image
        if path.is_symlink() or not path.is_file():
            raise ValueError(f'截图缺失: {key}')
        raw = path.read_bytes()
        if len(raw) < 33 or not raw.startswith(PNG):
            raise ValueError(f'截图无效: {key}')
        hashes[image] = hashlib.sha256(raw).hexdigest()
    if len(hashes) != len(REQUIRED_IMAGES) + 1:
        raise ValueError('各验收动作需要各自的截图')
    return hashes


def write_receipt(folder, receipt, data):
    with tempfile.NamedTemporaryFile(mode='w', encoding='utf-8', dir=folder, delete=False) as handle:
        temp = Path(handle.name)
        try:
            json.dump(data, handle, ensure_ascii=False, indent=2)
            handle.close()
            temp.replace(receipt)
        finally:
            temp.unlink(missing_ok=True)


def status(project, root, receipt):
    try:
        stored = read_json(receipt)
        if stored.get('source') != game_fingerprint(project):
            raise ValueError('验收以后游戏源码或配置发生变化，请重新试玩')
        run = stored.get('run')
        if not isinstance(run, str) or not run.startswith('run-') or Path(run).name != run:
            raise ValueError('验收记录无效')
        report = root / run / 'report.json'
        if report.resolve() != report or evidence(report) != stored.get('evidence'):
            raise ValueError('验收证据发生变化，请重新试玩')
    except (OSError, ValueError, AttributeError, TypeError) as error:
        print(f'NEEDS_PLAYTEST {error}')
        return 1
    print(f'PASS {report}')
    return 0


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--project', type=Path, default=Path.cwd())
    commands = parser.add_subparsers(dest='operation', required=True)
    commands.add_parser('fingerprint')
    commands.add_parser('status')
    runner = commands.add_parser('run')
    runner.add_argument('--config', required=True, type=Path)
    args = parser.parse_args()
    project = args.project.resolve(strict=True)
    if not (project / 'package.json').is_file():
        parser.error('在游戏项目根运行验收')
    if args.operation == 'fingerprint':
        print(game_fingerprint(project))
        return 0
    root = project / '.cocos-agent' / 'playtests'
    receipt = root / 'latest.json'
    if receipt.resolve() != receipt:
        parser.error('验收路径不能指向其他目录')
    if args.operation == 'status':
        return status(project, root, receipt)

    config = args.config.resolve(strict=True)
    program = Path(__file__).with_name('playtest-web.cjs').resolve(strict=True)
    root.mkdir(exist_ok=True, parents=True)
    try:
        with (root / '.gitignore').open('x') as ignored:
            ignored.write('*\n')
    except FileExistsError:
        pass
    folder = Path(tempfile.mkdtemp(prefix='run-', dir=root))
    report = folder / 'report.json'
    before = game_fingerprint(project)
    completed = subprocess.run(['node', str(program), '--config', str(config), '--out', str(folder)], cwd=project)
    if completed.returncode:
        print(f'NEEDS_PLAYTEST 浏览器验收未通过；本次证据路径 {folder}')
        return 1
    hashes = evidence(report)
    if game_fingerprint(project) != before:
        raise ValueError('试玩中发生了代码或配置变化，请重新构建、预览并试玩')
    write_receipt(root, receipt, {'source': before, 'run': folder.name, 'evidence': hashes})
    print(f'PASS {report}')
    return 0


if __name__ == '__main__':
    try:
        sys.exit(main())
    except (OSError, ValueError, TypeError) as error:
        sys.exit(str(error))
