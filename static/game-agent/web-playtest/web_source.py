"""Shared source identity and owned local state for the Web playtest."""
import hashlib
from pathlib import Path
import sqlite3


def source_fingerprint(root):
    digest = hashlib.sha256()
    for name in ('assets', 'settings', 'build-templates', 'package.json', 'tsconfig.json', 'profiles', 'extensions',
                 'preview-template', 'project.json', 'cocos.config.json', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'node_modules/.package-lock.json'):
        base = root / name
        files = sorted(base.rglob('*')) if base.is_dir() else [base]
        for path in files:
            if path.is_symlink() and path.is_dir():
                raise ValueError(f'请在当前工程内配置实际构建目录，暂不支持目录链接：{path.relative_to(root)}')
            if path.is_file() and path.name != '.DS_Store':
                digest.update(str(path.relative_to(root)).encode()+b'\0')
                with path.open('rb') as stream:
                    file_hash = hashlib.sha256()
                    for chunk in iter(lambda: stream.read(1024*1024), b''):
                        file_hash.update(chunk)
                    digest.update(file_hash.digest())
    return digest.hexdigest()


def open_state(path, app_id):
    for suffix in ('', '-journal', '-shm', '-wal'):
        target = Path(str(path) + suffix)
        if target.is_symlink() or (target.exists() and (not target.is_file() or target.stat().st_nlink != 1)):
            raise ValueError(f'保留已占用的试玩状态文件：{target.name}')
    existed = path.exists()
    db = sqlite3.connect(path, timeout=5)
    try:
        db.execute('PRAGMA trusted_schema=OFF')
        db.execute('BEGIN IMMEDIATE')
        owner = db.execute('PRAGMA application_id').fetchone()[0]
        if owner != app_id:
            if existed or owner or db.execute('SELECT 1 FROM sqlite_master LIMIT 1').fetchone():
                raise ValueError(f'保留已有数据库 {path.name}。请维护者核对并移开冲突文件后重试。')
            db.execute(f'PRAGMA application_id={app_id:d}')
        db.commit()
        return db
    except (sqlite3.Error, ValueError):
        db.close()
        raise
