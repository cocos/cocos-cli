"""Contract tests for the standalone capability-discovery command."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
from capabilities import query_api


SCRIPT = Path(__file__).with_name("capabilities.py")
CC = """declare module "cc" {
    export class Node {
        addComponent<T>(klass: T): T;
        addComponent(name: string): Component;
        private hidden(): void;
        protected other(): void;
    }
    export namespace gfx {
        export abstract class Device {
            abstract createBuffer(info: object): Buffer;
        }
    }
    export const sys: {
        hasFeature(name: string): boolean;
    };
    export namespace __private {
        export class InternalOnly {}
    }
    export { Node as BaseNode } from "cc";
}
"""


class Capabilities(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.engine = self.root / "engine"
        self.cli = self.root / "cli"
        self.game = self.root / "game"
        self.put(self.engine / "cc.config.json", json.dumps({
            "features": {"custom-pipeline": {"modules": ["custom-pipeline"], "dependentModules": ["base"]}}
        }, indent=4))
        self.put(self.engine / "exports/custom-pipeline.ts", "export * from '../cocos/rendering';")
        self.put(self.engine / "cocos/rendering/pass.ts", "export class OnlyInImplementation {}")
        self.put(self.engine / "bin/.declarations/cc.d.ts", CC)
        self.put(self.cli / "src/api/sample.ts", """export class SceneApi {
    // @tool('disabled')
    /*
    @tool('also-disabled')
    */
    @tool('scene-query-current')
    async queryCurrent() {}
    private close() {}
}""")
        self.put(self.cli / "src/commands/run.ts", ".command('run')")
        self.put(self.cli / "package.json", json.dumps({
            "name": "example-cli", "exports": {"./host/scene": {"types": "./dist/scene.d.ts"}}
        }, indent=2))
        self.put(self.cli / "packages/cocos-cli-types/scene.d.ts", "export declare function refresh(): void;")
        manifest = {"contributes": {"builder": {"register": True, "platform": "wechatgame"}}}
        self.put(self.cli / "packages/platforms/wechat/package.json", json.dumps(manifest))
        self.put(self.game / "assets/Main.ts", "export class Player {}")
        self.put(self.game / "temp/declarations/cc.d.ts", '/// <reference path="../../types/cc.d.ts"/>')
        self.put(self.game / "types/cc.d.ts", CC)

    @staticmethod
    def put(path, content):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content, encoding="utf-8")

    def query(self, *args, status=0, no_rg=False):
        env = os.environ.copy()
        if no_rg:
            env["PATH"] = ""
        result = subprocess.run([sys.executable, str(SCRIPT), "--json", *map(str, args)],
                                text=True, capture_output=True, env=env)
        self.assertEqual(status, result.returncode, result.stderr + result.stdout)
        return json.loads(result.stdout) if result.stdout else None

    def test_symbols_overloads_aliases_and_private_scope(self):
        for query, count, line in (("Node.addComponent", 2, 3), ("gfx.Device.createBuffer", 1, 10),
                                   ("sys.hasFeature", 1, 14), ("BaseNode", 1, 19)):
            with self.subTest(query=query):
                found = self.query(query, "--engine", self.engine, "--kind", "api")
                self.assertEqual(count, found["match_count"])
                self.assertEqual(line, found["results"][0]["line"])
                self.assertIn("api", found["verify"])
        for name in ("InternalOnly", "hidden", "other"):
            self.assertEqual([], self.query(name, "--engine", self.engine, "--kind", "api", status=1)["results"])
        self.query("Node.add", "--engine", self.engine, "--exact", status=1)
        self.assertEqual(2, self.query("Node.addComponent", "--engine", self.engine, "--exact")["match_count"])

    def test_independent_roots_and_reference_cycle(self):
        self.put(self.game / "types/cc.d.ts", CC + '/// <reference path="../temp/declarations/cc.d.ts"/>')
        found = self.query("sys.hasFeature", "--project", self.game, "--engine", self.engine)
        self.assertEqual(["project", "engine"], [r["origin"] for r in found["results"]])
        self.assertEqual(2, len(found["warnings"]))

    def test_find_protected_component_lifecycle_for_subclasses(self):
        self.put(self.game / "types/cc.d.ts", '''declare module "cc" {
    export class Component {
        protected onLoad?(): void;
        protected update?(dt: number): void;
        protected _getLocalBounds?(): void;
    }
    export class AnotherComponent {
        protected onLoad?(): void;
    }
}''')
        report = query_api(self.game, ("onLoad", "Component.update", "Component._getLocalBounds"))
        self.assertEqual(["cc.Component.onLoad"], [row["name"] for row in report["results"]["onLoad"]])
        self.assertEqual("protected update?(dt: number): void;", report["results"]["Component.update"][0]["detail"])
        self.assertFalse(report["results"]["Component._getLocalBounds"])

    def test_denied_project_declaration_preserves_bound_engine_results(self):
        restricted = self.game / "types/cc.d.ts"
        read_text = Path.read_text

        def restrict(path, *args, **kwargs):
            if path == restricted:
                raise PermissionError(path)
            return read_text(path, *args, **kwargs)

        with patch.object(Path, "read_text", restrict):
            result = query_api(self.game, ("Node.addComponent",), engine=self.engine)
        self.assertEqual(["engine", "engine"], [row["origin"] for row in result["results"]["Node.addComponent"]])
        self.assertIn("声明引用不可读 " + str(restricted), result["warnings"])

    def check_sources(self, *args, env=None):
        subprocess.run([sys.executable, str(SCRIPT.with_name("engine_update.py")),
                        "--project", str(self.game), *map(str, args), "check"],
                       env=env, text=True, capture_output=True, check=True)
        return self.game / ".cocos-agent/engine-state-v1.sqlite3"

    def test_project_uses_bound_sdk_and_read_only_task_lookup(self):
        state = self.check_sources("--engine", self.engine, "--cli", self.cli)
        before = (state.stat().st_mtime_ns, state.read_bytes())
        declarations = self.engine / "bin/.declarations/cc.d.ts"
        self.put(declarations, CC.replace("class Node", "class Button"))
        args = ("--project", self.game, "--kind", "api", "--exact")
        hit = self.query("Button", *args)["results"][0]
        self.assertEqual(("engine", str(declarations), 2), (hit["origin"], hit["path"], hit["line"]))
        self.assertEqual("project", self.query("sys.hasFeature", *args)["results"][0]["origin"])
        self.assertEqual("cli", self.query("scene-query-current", "--project", self.game,
                                          "--kind", "mcp", "--exact")["results"][0]["origin"])
        task = query_api(self.game, ("Button", "sys.hasFeature", "Unknown"))
        self.assertEqual(hit, task["results"]["Button"][0])
        self.assertEqual("project", task["results"]["sys.hasFeature"][0]["origin"])
        self.assertEqual([], task["results"]["Unknown"])
        self.assertEqual(before, (state.stat().st_mtime_ns, state.read_bytes()))

    def test_game_without_wrappers_uses_observed_engine_or_explicit_override(self):
        (self.game / "temp/declarations/cc.d.ts").unlink()
        (self.game / "settings").mkdir()
        self.check_sources(env={**os.environ, "COCOS_ENGINE_ROOT": str(self.engine),
                                "COCOS_CLI_ROOT": str(self.cli)})
        args = ("Node", "--project", self.game, "--kind", "api", "--exact")
        self.assertEqual("engine", self.query(*args)["results"][0]["origin"])
        other = self.root / "other"
        self.put(other / "cc.config.json", '{"features":{}}')
        self.put(other / "bin/.declarations/cc.d.ts", CC.replace("Node", "Alternate"))
        missing = self.query(*args, "--engine", other, status=1)
        self.assertEqual(str(other), missing["roots"]["engine"])
        self.assertEqual([], missing["results"])
        alt_cli = self.root / "other-cli"
        self.put(alt_cli / "dist/api/managing.js", "tool('scene-other')")
        result = self.query("scene-other", "--project", self.game, "--cli", alt_cli, "--exact", "--kind", "mcp")
        self.assertEqual(str(alt_cli), result["roots"]["cli"])
        self.assertNotIn("engine", result["roots"])
        bundled = alt_cli / "packages/engine"
        self.put(bundled / "cc.config.json", '{"features":{}}')
        self.put(bundled / "bin/.declarations/cc.d.ts", CC.replace("Node", "Alternate"))
        row = self.query("Alternate", "--project", self.game, "--cli", alt_cli, "--exact", "--kind", "api")["results"][0]
        self.assertEqual(str(bundled / "bin/.declarations/cc.d.ts"), row["path"])

    def test_unavailable_binding_falls_back_to_game_with_actionable_warning(self):
        self.check_sources("--engine", self.engine, "--cli", self.cli)
        self.engine.rename(self.root / "moved")
        result = self.query("Node", "--project", self.game, "--kind", "api", "--exact")
        self.assertEqual("project", result["results"][0]["origin"])
        self.assertNotIn("engine", result["roots"])
        self.assertTrue(any("--engine" in warning and str(self.engine) in warning
                            for warning in result["warnings"]))
        missing = self.root / "unbound"
        self.put(missing / "assets/Main.ts", "")
        result = self.query("Button", "--project", missing, "--kind", "api", "--exact", status=1)
        self.assertTrue(any("--engine" in warning for warning in result["warnings"]))
        self.assertFalse((missing / ".cocos-agent").exists())

    def test_editor_registrations_and_cli_types(self):
        for name, kind in (("SceneApi.queryCurrent", "editor"), ("refresh", "editor"),
                           ("scene-query-current", "mcp"), ("run", "command"), ("微信", "platform"),
                           ("example-cli/host/scene", "module")):
            with self.subTest(name=name):
                row = self.query(name, "--cli", self.cli, "--kind", kind)["results"][0]
                self.assertEqual((kind, "cli"), (row["kind"], row["origin"]))
                self.assertTrue(Path(row["path"]).is_file())
        self.query("disabled", "--cli", self.cli, "--kind", "mcp", status=1)
        self.query("SceneApi.close", "--cli", self.cli, "--kind", "editor", status=1)

    def test_feature_modules_overview_and_limits(self):
        found = self.query("--engine", self.engine, "--cli", self.cli, "--limit", 1)
        self.assertEqual(1, len(found["results"]))
        self.assertGreater(found["match_count"], 1)
        self.assertEqual(1, found["counts"]["feature"])
        found = self.query("自定义管线", "--engine", self.engine, "--kind", "feature")
        self.assertIn("dependentModules=base", found["results"][0]["detail"])
        self.assertEqual(2, self.query("--engine", self.engine, "--kind", "module")["match_count"])
        self.query("--engine", self.engine, "--limit", "0", status=2)
        self.query("--engine", self.game, status=2)

    def test_release_cli_and_mixed_indentation(self):
        release = self.root / "release"
        self.put(release / "packages/cocos-cli-types/scene.d.ts", "export declare function refresh(): void;")
        self.assertIn("tools/list", self.query("refresh", "--cli", release)["warnings"][0])
        self.put(release / "dist/api/scene.js", "    (0, decorator_js_1.tool)('scene-query-current'),")
        self.put(release / "dist/commands/run.cjs", "    .command('run')")
        self.put(release / "dist/api/scene.d.ts", "export declare class SceneApi {\n  queryCurrent(): void;\n}")
        for name, kind in (("scene-query-current", "mcp"), ("run", "command"), ("SceneApi.queryCurrent", "editor"),
                           ("decorator_js_1", "source")):
            result = self.query(name, "--cli", release, "--kind", kind)
            self.assertIn("dist/", result["results"][0]["path"])
        self.put(self.engine / "bin/.declarations/cc.d.ts", CC.replace("    ", "  "))
        self.assertEqual(1, self.query("gfx.Device.createBuffer", "--engine", self.engine,
                                       "--kind", "api", "--exact")["match_count"])

    def test_source_fallback_and_missing_declarations(self):
        (self.engine / "bin/.declarations/cc.d.ts").unlink()
        for no_rg in (False, True):
            found = self.query("OnlyInImplementation", "--engine", self.engine, no_rg=no_rg)
            self.assertEqual(("source", 1), (found["results"][0]["kind"], found["results"][0]["line"]))
            self.assertTrue(found["warnings"])
        self.query("MissingSymbol", "--engine", self.engine, status=1)
        self.query("--engine", self.engine, "--kind", "source", status=2)
        self.put(self.game / "temp/declarations/cc.d.ts", '/// <reference path="./missing.d.ts"/>')
        found = self.query("Node", "--project", self.game, "--kind", "api", status=1)
        self.assertTrue(any("缺失" in warning for warning in found["warnings"]))


if __name__ == "__main__":
    unittest.main()
