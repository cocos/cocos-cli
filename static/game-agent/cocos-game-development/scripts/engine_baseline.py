"""Reconstruct the initial comparable source snapshot while retaining observed local artifacts."""
import json
import os
from pathlib import Path
import shutil

from engine_sources import git, source_path


# Each entry identifies the source reviewed for the distributed skill.
SEEDS = {
    'engine': 'ec635d169bfb55342838a595116fa5b5f455c269',
    'bundled_engine': 'ff0f46ff81c3b5c5fd7f2c9603a88a1f5ef3f0d5',
    'cli': 'f82abe5fde1bbf123d2abdddf8b23ece02b91b7b',
}


def comparable_path(label, rel):
    # The rest of the snapshot remains exactly as first observed, including generated artifacts.
    if not source_path(label, rel):
        return False
    if rel.split('/', 1)[0] in ('bin', 'dist', 'build', 'builds', 'temp', 'library', 'coverage'):
        return False
    if label == 'cli' and rel.startswith('packages/') and '/dist/' in rel:
        return False
    if 'distributions' in Path(rel).parts or rel.lower().endswith(
            ('.tgz', '.tar', '.gz', '.7z', '.dmg', '.apk', '.ipa', '.rpk', '.map')):
        return False
    return True


def seed_key(label, root, sources):
    if label != 'engine':
        return label
    cli = sources.get('cli', {}).get('root')
    if cli and root == (Path(cli) / 'packages/engine').resolve():
        return 'bundled_engine'
    if root.name == 'engine' and root.parent.name == 'packages':
        return 'bundled_engine'
    return 'engine'


def seed_baseline(files, sources, seeds=None):
    """Return (files, sources, comparable labels); unknown inputs are first observations.

    The optional mapping accepts engine, bundled_engine and cli Git commit IDs. No repository,
    index, game asset or release artifact is written by this operation.
    """
    revisions = SEEDS if seeds is None else seeds
    before = files.copy()
    origins = {label: dict(source) for label, source in sources.items()}
    labels = []
    if not shutil.which('git'):
        return before, origins, labels
    for label in ('engine', 'cli'):
        source = sources.get(label, {})
        if not source.get('commit') or not source.get('root'):
            continue
        root = Path(source['root']).resolve()
        ref = revisions.get(seed_key(label, root, sources))
        if not ref:
            continue
        # The checked root must own the history. A packaged SDK inside a game's Git worktree
        # otherwise inherits the game's commits and paths from git -C.
        top = git(root, 'rev-parse', '--show-toplevel', optional=True)
        if not top or Path(os.fsdecode(top.rstrip(b'\n'))).resolve() != root:
            continue
        # A partial clone may fetch missing objects during a read. Use only its local cache.
        partial = git(root, 'config', '--get-regexp', r'^extensions\.partialclone$|^remote\..*\.promisor$',
                      optional=True)
        flags = ['--no-lazy-fetch'] if partial else []
        commit = git(root, *flags, 'rev-parse', '--verify', '--end-of-options', ref + '^{commit}', optional=True)
        if not commit:
            continue
        oid = commit.decode().strip()
        meta = git(root, *flags, 'show', '-s', '--format=%cI', oid, optional=True)
        raw = git(root, *flags, 'diff', '--raw', '-z', '--no-abbrev', '--no-renames', '--no-ext-diff',
                  '--ignore-submodules=all', oid, '--', optional=True)
        loose = git(root, *flags, 'ls-files', '-o', '--exclude-standard', '-z', optional=True)
        if meta is None or raw is None or loose is None:
            continue
        # Untracked, non-ignored sources are additions. Apply Git's old blobs afterwards so a
        # formerly tracked path that was removed from the index but still exists is reconstructed.
        for name in loose.split(b'\0'):
            if name:
                rel = os.fsdecode(name)
                if comparable_path(label, rel):
                    before.pop(label + '/' + rel, None)
        parts = raw.split(b'\0')
        for header, name in zip(parts[::2], parts[1::2]):
            old_mode, new_mode, old_blob, _, _status = header.lstrip(b':').split()
            rel = os.fsdecode(name)
            if not comparable_path(label, rel) or b'160000' in (old_mode, new_mode):
                continue
            key = label + '/' + rel
            if old_mode == b'000000':
                before.pop(key, None)
            elif before.get(key) != old_blob.decode():
                before[key] = old_blob.decode()
        previous = {'root': source['root'], 'commit': oid, 'commit_date': meta.decode().strip()}
        package = git(root, *flags, 'show', oid + ':package.json', optional=True)
        if package:
            try:
                previous['version'] = json.loads(package).get('version', '')
            except (ValueError, AttributeError):
                pass
        origins[label] = previous
        labels.append(label)
    return before, origins, labels
