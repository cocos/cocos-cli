"""Refresh the CLI's offline Agent distribution from an explicit cocos4 checkout."""
import argparse
import filecmp
import shutil
from pathlib import Path

TARGET = Path(__file__).resolve().parents[1] / 'static/game-agent'
SKILL = 'cocos-game-development'
TOP_LEVEL = ('setup.py', 'install.py', 'previous-install.json')
WEB = ('install.py', 'client.py', 'request_hook.py', 'hud.cjs', 'replay.cjs',
       'web_source.py', 'portable_tools.py', 'plan.md')


def distribution(source):
    files = {Path(name) for name in TOP_LEVEL}
    files.update(Path('web-playtest', name) for name in WEB)
    if not (source / SKILL / 'SKILL.md').is_file():
        raise ValueError(f'Missing skill in {source}')
    for path in (source / SKILL).rglob('*'):
        if (path.is_file() and '__pycache__' not in path.relative_to(source).parts
                and path.suffix not in ('.pyc', '.pyo') and path.name != '.DS_Store'):
            files.add(path.relative_to(source))
    for relative in sorted(files):
        if not (source / relative).is_file() or (source / relative).resolve() != source / relative:
            raise ValueError(f'Missing or linked source file: {relative}')
    return files


def sync(source, check):
    files = distribution(source)
    current = {p.relative_to(TARGET) for p in TARGET.rglob('*') if p.is_file()}
    changed = [p for p in sorted(files) if p not in current
               or not filecmp.cmp(source / p, TARGET / p, shallow=False)]
    obsolete = sorted(current - files)
    if check:
        for path in changed + obsolete:
            print(f'Out of sync: {path}')
        return bool(changed or obsolete)
    for path in changed:
        output = TARGET / path
        output.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(source / path, output)
    for path in obsolete:
        (TARGET / path).unlink()
    print(f'{len(files)} Agent distribution files; {len(changed)} updated, {len(obsolete)} removed.')
    return False


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('engine', type=Path, help='cocos4 repository root')
    parser.add_argument('--check', action='store_true', help='Report drift and exit without changing files')
    args = parser.parse_args()
    try:
        raise SystemExit(sync(args.engine.resolve() / 'docs/game-agent', args.check))
    except (OSError, ValueError) as error:
        parser.exit(1, f'{error}\n')
