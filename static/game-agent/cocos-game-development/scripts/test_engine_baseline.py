"""Initial source baseline, including local and release-only projects."""
import os
from pathlib import Path
import sqlite3
import sys
import tempfile
import unittest

sys.dont_write_bytecode = True
from engine_baseline import seed_baseline
from engine_sources import capture, git


class SeedTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.game = self.root / 'game'
        self.game.mkdir()
        self.db = sqlite3.connect(':memory:')
        self.addCleanup(self.db.close)
        self.db.execute('CREATE TABLE blobs (id TEXT PRIMARY KEY, value BLOB NOT NULL)')

    @staticmethod
    def write(root, rel, text):
        path = root / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)

    def checkout(self, root, entries):
        root.mkdir(parents=True)
        git(root, 'init', '-q')
        entries = {'package.json': '{"version":"1"}', **entries}
        for path, content in entries.items():
            self.write(root, path, content)
        git(root, 'add', '--', *entries)
        return self.commit(root)

    @staticmethod
    def commit(root):
        git(root, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
            'commit', '-qm', 'fixture snapshot')
        return git(root, 'rev-parse', 'HEAD').decode().strip()

    def snapshot(self, engine=None, cli=None):
        files, sources, _ = capture(self.game, engine, cli, {}, self.db)
        return files, sources

    def test_committed_staged_unstaged_untracked_and_observed_artifacts(self):
        root = self.root / 'standalone'
        base = self.checkout(root, {
            'cocos/changed.ts': 'old', 'cocos/deleted.ts': 'old deleted',
            'cocos/staged.ts': 'stage old', 'cocos/keep.ts': 'keep',
            'cocos/readded.ts': 'original content', 'cocos/old-name.ts': 'rename contents',
            'docs/game-agent/SKILL.md': 'old rules',
            '.editor-settings/settings.json': '{"editor":"local"}',
            '.github/workflows/build.yml': 'name: Build',
            '.gitignore': '/bin/\n',
        })
        git(root, 'mv', '--', 'cocos/old-name.ts', 'cocos/new-name.ts')
        self.write(root, 'cocos/introduced.ts', 'added in a commit')
        self.write(root, 'package.json', '{"version":"2"}')
        git(root, 'add', '--', 'cocos/introduced.ts', 'package.json')
        self.commit(root)
        self.write(root, 'cocos/changed.ts', 'working tree only')
        self.write(root, 'cocos/staged.ts', 'changed in index only')
        git(root, 'add', '--', 'cocos/staged.ts')
        (root / 'cocos/deleted.ts').unlink()
        git(root, 'rm', '-q', '--cached', '--', 'cocos/readded.ts')
        self.write(root, 'cocos/readded.ts', 'replacement reappeared untracked')
        self.write(root, 'cocos/fresh.ts', 'untracked implementation')
        self.write(root, 'tools/distributions/sdk.tgz', 'observed archive')
        self.write(root, 'bin/.declarations/cc.d.ts', 'observed artifact')
        self.write(root, 'docs/game-agent/SKILL.md', 'new rules')
        self.write(root, '.editor-settings/settings.json', '{"editor":"local change"}')
        self.write(root, '.local-tools/preferences.json', '{}')
        self.write(self.game, 'temp/declarations/cc.env.d.ts', 'observed game declaration')
        files, sources = self.snapshot(engine=root)
        self.assertNotIn('engine/.editor-settings/settings.json', files)
        self.assertNotIn('engine/.local-tools/preferences.json', files)
        self.assertIn('engine/.github/workflows/build.yml', files)
        original = dict(files)
        earlier, origins, labels = seed_baseline(files, sources, {'engine': base})
        self.assertEqual(original, files)
        self.assertEqual(['engine'], labels)
        expected = {'cocos/changed.ts', 'cocos/deleted.ts', 'cocos/staged.ts', 'cocos/fresh.ts',
                    'cocos/introduced.ts', 'cocos/readded.ts', 'cocos/old-name.ts', 'cocos/new-name.ts',
                    'package.json'}
        self.assertEqual({'engine/' + path for path in expected},
                         {key for key in earlier.keys() | files.keys() if earlier.get(key) != files.get(key)})
        self.assertEqual('2', sources['engine']['version'])
        self.assertEqual('1', origins['engine']['version'])
        self.assertEqual(base, origins['engine']['commit'])
        self.assertEqual(sources['declarations'], origins['declarations'])
        name = 'cocos/readded.ts'
        self.assertEqual(git(root, 'rev-parse', base + ':' + name).decode().strip(), earlier['engine/' + name])

    def test_distinct_seed_for_bundled_engine_and_cli(self):
        cli = self.root / 'tool'
        cli_base = self.checkout(cli, {'src/api/test.ts': 'old', '.gitignore': '/packages/engine/\n',
                                       'tools/release/main.ts': 'local distribution helper'})
        engine = cli / 'packages/engine'
        eng_base = self.checkout(engine, {'cc.config.json': '{}', 'cocos/test.ts': 'original'})
        self.write(cli, 'src/api/test.ts', 'now')
        (cli / 'tools/release/main.ts').unlink()
        self.write(engine, 'cocos/test.ts', 'now')
        files, sources = self.snapshot(engine, cli)
        mapping = {'engine': 'ffffffff', 'bundled_engine': eng_base, 'cli': cli_base}
        old, origins, labels = seed_baseline(files, sources, mapping)
        self.assertEqual({'engine', 'cli'}, set(labels))
        self.assertEqual(eng_base, origins['engine']['commit'])
        self.assertEqual(cli_base, origins['cli']['commit'])
        self.assertNotEqual(files['cli/src/api/test.ts'], old['cli/src/api/test.ts'])
        self.assertNotIn('cli/tools/release/main.ts', old)
        self.assertNotEqual(files['engine/cocos/test.ts'], old['engine/cocos/test.ts'])
        # Explicit engine-only bindings still identify the SDK's packages/engine.
        labels = seed_baseline(*self.snapshot(engine), mapping)[2]
        self.assertEqual(['engine'], labels)
        # Multiple SDK installations can reference the same engine through a symlink.
        relocated = self.root / 'other-engine'
        os.rename(engine, relocated)
        engine.symlink_to(relocated, target_is_directory=True)
        files, sources = self.snapshot(relocated, cli)
        self.assertIn('engine', seed_baseline(files, sources, mapping)[2])

    def test_unknown_release_history_and_nested_git_keep_first_observation(self):
        root = self.root / 'vendor'
        base = self.checkout(root, {'src/tool.ts': 'original'})
        files, sources = self.snapshot(engine=root)
        self.assertEqual((files, sources, []), seed_baseline(files, sources, {'engine': 'ff7816ab'}))
        package = root / 'sdk'
        self.write(package, 'package.json', '{"version":"release"}')
        self.write(package, '.editor-settings/settings.json', '{}')
        self.write(package, 'bin/.declarations/cc.d.ts', 'observed artifact')
        files, sources = self.snapshot(engine=package)
        self.assertNotIn('engine/.editor-settings/settings.json', files)
        self.assertIn('engine/bin/.declarations/cc.d.ts', files)
        self.assertEqual((files, sources, []), seed_baseline(files, sources, {'engine': base}))
        # Even a supplied commit must not let a nested plain directory claim its parent's Git history.
        sources['engine']['commit'] = base
        self.assertEqual((files, sources, []), seed_baseline(files, sources, {'engine': base}))


if __name__ == '__main__':
    unittest.main()
