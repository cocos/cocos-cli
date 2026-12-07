#!/usr/bin/env python3
"""Locate Cocos declarations, feature entries, registrations and implementation clues."""
import argparse
from collections import Counter
from contextlib import closing
import json
from pathlib import Path
import re
import shutil
import sqlite3
import subprocess
import sys
from typing import NamedTuple
import zlib


ROUTES = {
    "feature": "核对 modules、dependentModules 和游戏的引擎裁剪选项，构建后在目标平台启动对应场景。",
    "module": "沿入口的 export/import、包 exports 或目录内 index 定位实现。引擎模块继续核对 feature，CLI 子路径核对实际安装版本。",
    "api": "在游戏组件中按所属模块导入，用游戏 tsconfig 检查签名，在目标平台触发一次最小行为。",
    "editor": "在编辑器或 CLI 源码中确认实际包入口和服务绑定，调用后读回结果。涉及资产时保存、重开核对。",
    "mcp": "在实际服务发 tools/list 核对名称和 inputSchema，再调用并查询编辑器状态。",
    "platform": "核对 builder 的 config 和 hooks，用开发参数构建、检查产物入口，再在目标宿主运行。",
    "command": "用实际 CLI 的命令加 --help 核对参数，再在独立游戏工程执行。",
    "source": "打开匹配行检查定义和调用方，追到公开导出或工具注册，再在目标环境验证。",
}
TOPICS = {
    "场景": ["Scene", "scene-open", "scene-query-current"], "节点": ["Node", "scene-graph"],
    "组件": ["Component", "Node.addComponent", "scene-add-component"],
    "预制体": ["Prefab", "create-prefab-from-node"], "动画": ["animation", "Animation", "SkeletalAnimation"],
    "物理": ["physics-framework", "PhysicsSystem", "Collider"], "碰撞": ["Collider", "Collider2D"],
    "资源": ["AssetManager", "asset", "resources"], "音频": ["AudioSource", "audio"],
    "材质": ["Material", "MaterialInstance"], "着色器": ["EffectAsset", "Pass"],
    "shader": ["EffectAsset", "Pass"], "自定义管线": ["custom-pipeline", "PipelineBuilder", "rendering"],
    "性能": ["profiler", "Profiler"], "图形后端": ["gfx", "gfx.Device", "gfx-webgpu"],
    "粒子": ["ParticleSystem", "ParticleSystem2D"], "地形": ["Terrain", "terrain"],
    "地图": ["tiled-map", "TiledMap"], "输入": ["Input", "input"], "补间": ["Tween", "tween"],
    "微信": ["wechatgame"], "小游戏": ["pal/minigame", "wechatgame", "bytedance-mini-game"],
}
ID = r"[A-Za-z_$][\w$]*"
MODULE = re.compile(r"""declare\s+(?:module\s+["']([^"']+)["']|namespace\s+([\w$]+))\s*\{""")
DECL = re.compile(rf"(?:(export)\s+)?(?:declare\s+)?(?:abstract\s+)?(const enum|namespace|class|interface|enum|type|function|const|let|var|import)\s+({ID})\b")
MEMBER = re.compile(rf"(?:(?:public|protected|static|abstract|readonly|override|get|set)\s+)*({ID})\s*\??\s*(?=[:(<])")
COMPONENT_LIFECYCLE = {"onLoad", "start", "onEnable", "onDisable", "update", "lateUpdate", "onDestroy"}
REFERENCE = re.compile(r"""^\s*///\s*<reference\s+path=["']([^"']+\.d\.ts)["']""", re.M)
TOOL = re.compile(r"""^\s*@tool\(\s*['"]([^'"]+)['"]""")
COMPILED_TOOL = re.compile(r"""^\s*(?:\(\s*0,\s*[\w$]+\.tool\s*\)|(?:[\w$]+\.)?tool)\(\s*['"]([^'"]+)['"]""")
COMMAND = re.compile(r"""\.command\(\s*['"]([^'"]+)['"]""")
API_CLASS = re.compile(rf"^export class ({ID})")
API_METHOD = re.compile(rf"^    (?:(?:public|static|async|override|get|set)\s+)*({ID})\s*(?=[(<])")
SUFFIXES = {".ts", ".js", ".mjs", ".cjs", ".c", ".cpp", ".mm", ".m", ".h", ".hpp", ".effect", ".chunk"}
IGNORE = {"node_modules", ".git", "dist", "build", "temp", "__tests__", "tests"}
ROOT_MARKERS = {"engine": ("cc.config.json",), "cli": ("src/api", "dist", "packages/cocos-cli-types"),
                "project": ("assets",)}


class Entry(NamedTuple):
    kind: str
    name: str
    path: str
    line: int
    detail: str
    origin: str = ""


def code_lines(text):
    """Retain physical line numbers and indentation in generated declarations."""
    block = False
    for line_no, line in enumerate(text.splitlines(), 1):
        if block:
            end = line.find("*/")
            if end == -1:
                continue
            line = line[end + 2:]
            block = False
        while line.lstrip().startswith("/*"):
            end = line.find("*/", line.find("/*") + 2)
            if end == -1:
                block = True
                line = ""
                break
            line = line[end + 2:]
        if line.strip() and not line.lstrip().startswith("//"):
            yield line_no, line.expandtabs(4)


def declarations(path, text, kind, file_module=None):
    """Read the layout of Cocos-generated declarations. Keep overload evidence by line."""
    parents = []
    if file_module:
        parents.append([-1, file_module, "file", False, 0])
    for n, line in code_lines(text):
        s = line.strip()
        indent = len(line) - len(line.lstrip())
        while parents and indent <= parents[-1][0]:
            parents.pop()
        ambient = MODULE.match(s)
        if ambient:
            name = ambient.group(1) or ambient.group(2)
            parents.append([indent, name, "ambient", False, None])
            yield Entry(kind, name, str(path), n, s)
            continue
        if not parents:
            continue
        _, owner, container, hidden, child_indent = parents[-1]
        if hidden or (child_indent is not None and indent != child_indent):
            continue
        if child_indent is None:
            parents[-1][4] = indent
        if container in ("ambient", "namespace", "file"):
            declaration = DECL.match(s)
            if not declaration:
                aliases = re.match(r"export\s*\{([^}]+)\}", s)
                if aliases:
                    for part in aliases.group(1).split(","):
                        pair = part.strip().split(" as ")
                        if all(re.fullmatch(ID, x) for x in pair):
                            yield Entry(kind, owner + "." + pair[-1], str(path), n, "export " + part.strip())
                continue
            exported, category, name = declaration.groups()
            # External-module files have private top-level helper types.
            if not exported and (container == "file" or category == "import"):
                continue
        elif container in ("const enum", "enum"):
            m = re.match(rf"({ID})\s*(?:[=,]|$)", s)
            if not m:
                continue
            category, name = "member", m.group(1)
        else:
            m = MEMBER.match(s)
            if not m:
                continue
            category, name = "member", m.group(1)
            if s.startswith("protected ") and (owner != "cc.Component" or name not in COMPONENT_LIFECYCLE):
                continue
        qualified = owner + "." + name
        if name != "__private":
            yield Entry(kind, qualified, str(path), n, s[:220])
        if "{" in s and s.endswith("{") and category != "function":
            parents.append([indent, qualified, category, name == "__private", None])


def line_containing(text, pattern):
    return next((n for n, line in enumerate(text.splitlines(), 1) if pattern.search(line)), 1)


def inventory(engine, cli, project, warnings, api_only=False):
    rows = []
    seen = set()
    def read_declaration(path, kind, origin, file_module=None):
        if api_only and kind != "api":
            return
        try:
            path = path.resolve()
            if path in seen:
                return
            seen.add(path)
            if not path.is_file():
                warnings.append("声明引用缺失 " + str(path))
                return
            content = path.read_text(encoding="utf-8-sig")
        except PermissionError:
            warnings.append("声明引用不可读 " + str(path))
            return
        for ref in REFERENCE.findall(content):
            target = path.parent / ref
            warnings.append("声明引用 " + str(path) + " → " + str(target))
            read_declaration(target, kind, origin)
        rows.extend(r._replace(origin=origin) for r in declarations(path, content, kind, file_module))

    if project:
        files = sorted((project / "temp/declarations").glob("*.d.ts"))
        if not files:
            if engine:
                warnings.append("游戏尚无 temp/declarations/*.d.ts，改查引擎声明 " + str(engine / "bin/.declarations"))
            else:
                warnings.append("游戏尚无 temp/declarations/*.d.ts；传入 --engine 实际引擎目录，或使用该项目实际 CLI 初始化并检查 tsconfig。")
        for path in files:
            read_declaration(path, "editor" if ".editor." in path.name else "api", "project")
    engine_start = len(rows)
    if engine and not api_only:
        path = engine / "cc.config.json"
        config = path.read_text()
        for name, info in json.loads(config)["features"].items():
            line = line_containing(config, re.compile(r'^\s*' + re.escape(json.dumps(name)) + r'\s*:'))
            parts = [key + "=" + ",".join(info[key]) for key in ("modules", "dependentModules") if info.get(key)]
            rows.append(Entry("feature", name, str(path), line, " ".join(parts)))
        for folder in ("exports", "editor/exports"):
            for path in sorted((engine / folder).glob("*.ts")):
                line = line_containing(path.read_text(), re.compile(r"^\s*(?:export|import)\b"))
                rows.append(Entry("module", folder + "/" + path.stem, str(path), line, "模块入口"))
        for folder in ("cocos", "native/cocos"):
            for path in sorted((engine / folder).glob("*")):
                if path.is_dir() and not path.name.startswith("."):
                    rows.append(Entry("module", folder + "/" + path.name, str(path), 0, "源码目录"))
    if engine:
        files = sorted((engine / "bin/.declarations").glob("*.d.ts"))
        if not files:
            warnings.append("引擎尚无 bin/.declarations，先查模块入口。API 声明可来自 --project。")
        for path in files:
            read_declaration(path, "editor" if ".editor." in path.name else "api", "engine")
    cli_start = len(rows)
    if cli and not api_only:
        cli_source = (cli / "src/api").is_dir()
        tree = "src" if cli_source else "dist"
        if not cli_source:
            warnings.append("CLI 源码缺失，按发行文件索引。用实际 CLI --help 和 MCP tools/list 核对运行中的接口。")
        manifest = cli / "package.json"
        if manifest.is_file():
            content = manifest.read_text()
            package = json.loads(content)
            for subpath, target in package.get("exports", {}).items():
                line = line_containing(content, re.compile(r'^\s*' + re.escape(json.dumps(subpath)) + r'\s*:'))
                base = package.get("name", "cocos-cli")
                name = base if subpath == "." else base + "/" + subpath.lstrip("./")
                rows.append(Entry("module", name, str(manifest), line,
                                  "package exports " + json.dumps(target, ensure_ascii=False)))
        for folder in (tree + "/api", tree + "/core"):
            for path in sorted((cli / folder).glob("*")):
                if path.is_dir() and path.name not in IGNORE:
                    rows.append(Entry("module", folder + "/" + path.name, str(path), 0, "CLI 模块目录"))
        for path in sorted((cli / "packages/cocos-cli-types").glob("*.d.ts")):
            module = "@cocos/cocos-cli-types" + ("" if path.stem == "index.d" else "/" + path.name[:-5])
            read_declaration(path, "editor", "cli", module)
        if not cli_source:
            for path in sorted((cli / "dist").rglob("*.d.ts")):
                if {"tests", "__tests__", "node_modules"}.intersection(path.relative_to(cli).parts):
                    continue
                # The physical path identifies an artifact, not a package import specifier.
                module = str(path.relative_to(cli))[:-5]
                read_declaration(path, "editor", "cli", module)
        for folder, pattern, kind in ((tree + "/api", TOOL if cli_source else COMPILED_TOOL, "mcp"),
                                      (tree + "/commands", COMMAND, "command")):
            suffixes = {".ts"} if cli_source else {".cjs", ".js", ".mjs"}
            for path in sorted(p for p in (cli / folder).rglob("*") if p.suffix in suffixes):
                owner = None
                for n, line in code_lines(path.read_text()):
                    if kind == "mcp" and cli_source:
                        cls = API_CLASS.match(line)
                        if cls:
                            owner = cls.group(1)
                            rows.append(Entry("editor", owner, str(path), n, "CLI API 类 " + line.strip()))
                        elif line.startswith("}"):
                            owner = None
                        elif owner:
                            method = API_METHOD.match(line)
                            if method and method.group(1) != "constructor":
                                rows.append(Entry("editor", owner + "." + method.group(1), str(path), n,
                                                  "CLI API 类方法 " + line.strip()[:190]))
                    match = pattern.search(line)
                    if match:
                        rows.append(Entry(kind, match.group(1), str(path), n, line.strip()))
        for folder in ("packages/platforms", tree + "/core/builder/platforms"):
            for path in sorted((cli / folder).glob("*/package.json")):
                content = path.read_text()
                builder = json.loads(content).get("contributes", {}).get("builder", {})
                if builder.get("platform") and builder.get("register"):
                    line = line_containing(content, re.compile(r'"platform"\s*:'))
                    rows.append(Entry("platform", builder["platform"], str(path), line,
                                      "config=" + str(builder.get("config")) + " hooks=" + str(builder.get("hooks"))))
    return [r if r.origin else r._replace(origin="engine" if engine_start <= i < cli_start else "cli")
            for i, r in enumerate(rows)]


def source_hits(query, engine, cli, project):
    """First literal occurrence per file. Native and editor hits remain implementation clues."""
    roots = []
    cli_tree = "dist" if cli and not (cli / "src/api").is_dir() else "src"
    ignored = IGNORE - {"dist"} if cli_tree == "dist" else IGNORE
    ignored = ignored | {"pal"}
    for root, folders in ((engine, ("cocos", "exports", "editor", "@types", "native/cocos")),
                          (cli, (cli_tree, "packages/platforms", "packages/cocos-cli-types")),
                          (project, ("assets",))):
        if root:
            roots.extend(root / f for f in folders if (root / f).is_dir())
    if not roots:
        return []
    hits = []
    if shutil.which("rg"):
        args = ["rg", "--no-config", "--no-heading", "--with-filename", "--line-number", "--max-count", "1",
                "--ignore-case", "--fixed-strings", "--color", "never"]
        for ext in sorted(SUFFIXES):
            args.extend(["-g", "*" + ext])
        for name in sorted(ignored):
            args.extend(["-g", "!**/" + name + "/**"])
        run = subprocess.run(args + ["--", query] + list(map(str, roots)), capture_output=True,
                             text=True, errors="replace")
        if run.returncode not in (0, 1):
            raise OSError(run.stderr.strip())
        for line in run.stdout.splitlines():
            match = re.match(r"^(.+?):(\d+):(.*)$", line)
            if match:
                file, number, snippet = match.groups()
                hits.append(Entry("source", Path(file).name, file, int(number), snippet.strip()[:220]))
    else:
        import os
        for root in roots:
            for folder, directories, files in os.walk(root):
                directories[:] = [d for d in directories if d not in ignored and not d.startswith(".")]
                for name in files:
                    path = Path(folder) / name
                    if path.suffix not in SUFFIXES:
                        continue
                    with path.open(encoding="utf-8", errors="replace") as stream:
                        for n, line in enumerate(stream, 1):
                            if query.casefold() in line.casefold():
                                hits.append(Entry("source", name, str(path), n, line.strip()[:220]))
                                break
    def origin(path):
        for key, base in (("project", project), ("engine", engine), ("cli", cli)):
            if base and base in Path(path).parents:
                return key
        return "source"
    return sorted((e._replace(origin=origin(e.path)) for e in hits), key=lambda e: (e.path, e.line))


def rank(row, query):
    full = row.name.casefold()
    leaf = re.split(r"[./]", full)[-1]
    if full == query:
        return 0
    if full.endswith("." + query) or full.endswith("/" + query):
        return 1
    if leaf.startswith(query):
        return 2
    if query in full:
        return 3
    return None


def project_sources(project, warnings):
    """Read the update check's explicit bindings or its last observation for this project."""
    state = project / ".cocos-agent/engine-state-v1.sqlite3"
    if not state.exists():
        return {}
    if state.resolve() != state:
        warnings.append(f"学习状态路径含符号链接，请传 --engine 或 --cli 指定实际来源：{state}")
        return {}
    if state.stat().st_size == 0:
        # A first scan can roll back before the schema is committed.
        return {}
    # Import the state reader only when querying a managed game. Opening with
    # mode=ro never creates the database or runs an update check.
    sys.dont_write_bytecode = True
    from engine_update import get
    try:
        with closing(sqlite3.connect(state.as_uri() + "?mode=ro", uri=True)) as db:
            db.execute("BEGIN")
            bindings = get(db, "bindings", {})
            observed = get(db, "observed", {}).get("sources", {})
            roots = {}
            for name in ("engine", "cli"):
                if name in bindings:
                    roots[name] = bindings[name]
                elif observed.get("project", {}).get("root") == str(project) and name in observed:
                    roots[name] = observed[name]["root"]
            return roots
    except (sqlite3.Error, ValueError, zlib.error, KeyError, TypeError, AttributeError) as error:
        warnings.append(f"无法读取项目的 SDK 绑定，请传 --engine 或 --cli 指定实际来源：{error}")
        return {}


def bound_root(name, roots, warnings):
    if name not in roots:
        return None
    value = roots[name]
    if isinstance(value, str) and Path(value).is_absolute():
        path = Path(value)
        try:
            if any((path / marker).exists() for marker in ROOT_MARKERS[name]):
                return path.resolve()
        except PermissionError:
            warnings.append(f"项目记录的 {name} 入口受访问限制，可查询工程声明。")
            return None
    warnings.append(f"项目记录的 {name} 入口无效：{value}。用 --{name} 指定实际目录。")
    return None


def query_api(project, names, *, engine=None, project_only=False):
    """Resolve several exact symbols in one declaration scan for a task recipe."""
    warnings = []
    project = Path(project).resolve()
    if project_only:
        engine = None
    else:
        roots = {"engine": str(engine)} if engine is not None else project_sources(project, warnings)
        engine = bound_root("engine", roots, warnings)
    results = {name: [] for name in names}
    if results:
        try:
            rows = inventory(engine, None, project, warnings, api_only=True)
        except (OSError, ValueError) as error:
            warnings.append(f"声明读取失败：{error}")
        else:
            for name in results:
                matches = [(score, row.origin != "project", len(row.name), row) for row in rows
                           if (score := rank(row, name.casefold())) in (0, 1)]
                results[name] = [row._asdict() for _, _, _, row in sorted(matches)[:2]]
    return {"results": results, "warnings": warnings}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("query", nargs="?", default="")
    for root in ("engine", "cli", "project"):
        parser.add_argument("--" + root, type=Path)
    parser.add_argument("--kind", choices=["all", *ROUTES], default="all")
    parser.add_argument("--exact", action="store_true", help="只匹配完整名或末尾完整限定名，不扩展主题")
    parser.add_argument("--limit", type=int, default=15)
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args()
    if args.limit < 1:
        parser.error("--limit must be positive")
    if not (args.engine or args.cli or args.project):
        here = Path.cwd()
        if (here / "cc.config.json").is_file():
            args.engine = here
        elif any((here / item).is_dir() for item in ("src/api", "packages/cocos-cli-types")):
            args.cli = here
        elif (here / "assets").is_dir():
            args.project = here
        else:
            parser.error("请提供 --engine、--cli 或 --project")
    for key, markers in ROOT_MARKERS.items():
        path = getattr(args, key)
        if path:
            path = path.expanduser().resolve()
            if not any((path / marker).exists() for marker in markers):
                parser.error(f"--{key} 需要其中一个入口 {', '.join(markers)}: {path}")
            setattr(args, key, path)

    query = args.query.strip()
    if not query and args.kind == "source":
        parser.error("--kind source 需要查询字词")
    if args.exact and (not query or args.kind == "source"):
        parser.error("--exact 需要查询索引名称；源码字面量检索用 --kind source")
    warnings = []
    project_only = args.project and not (args.engine or args.cli)
    if project_only:
        bound = project_sources(args.project, warnings)
        for key in ("engine", "cli"):
            setattr(args, key, bound_root(key, bound, warnings))
    elif args.project and args.cli and not args.engine:
        bundled = args.cli / "packages/engine"
        if (bundled / "cc.config.json").is_file():
            args.engine = bundled.resolve()
    roots = (args.engine, args.cli, args.project)
    bound_api = bool(project_only and args.kind == "api")
    try:
        index = [] if args.kind == "source" else inventory(*roots, warnings, api_only=bound_api)
        counts = dict(sorted(Counter(row.kind for row in index).items()))
        selected = [r for r in index if args.kind in ("all", r.kind)]
        if query:
            terms = [query] if args.exact else [query] + TOPICS.get(query.casefold(), [])
            ranked = []
            for row in selected:
                scores = [(score, i) for i, t in enumerate(terms) if (score := rank(row, t.casefold())) is not None]
                if scores and (not args.exact or min(scores)[0] <= 1):
                    ranked.append((min(scores), row.origin != "project" if bound_api else False,
                                   len(row.name), row.name, row.origin != "project", row))
            selected = [item[-1] for item in sorted(ranked)]
            if args.kind == "source" or (args.kind == "all" and not selected and not args.exact):
                selected = source_hits(query, *roots)
        elif args.kind == "all":
            selected = [r for r in index if r.kind in ("feature", "module", "command", "platform")]
        if query and not selected:
            if args.kind in ("mcp", "command", "platform"):
                if args.project and not args.cli:
                    warnings.append("尚无当前项目的 CLI 入口，用 --cli 指定实际安装目录。")
                warnings.append(ROUTES[args.kind])
            else:
                warnings.append("可用未限定的成员名直接检索实际 .d.ts，再检查别名、extends 和游戏 tsconfig 的类型推导。")
    except (OSError, ValueError, KeyError) as error:
        parser.exit(2, f"索引读取失败: {error}\n")
    output = {"roots": {k: str(getattr(args, k)) for k in ("engine", "cli", "project") if getattr(args, k)},
              "counts": counts, "match_count": len(selected), "warnings": warnings,
              "results": [row._asdict() for row in selected[:args.limit]],
              "verify": {key: ROUTES[key] for key in dict.fromkeys(r.kind for r in selected[:args.limit])}}
    if args.json:
        print(json.dumps(output, ensure_ascii=False, indent=2))
    else:
        if not query:
            print("索引条目量", "  ".join(f"{k}={v}" for k, v in counts.items()))
        print(f"命中 {len(selected)} 条，显示 {min(len(selected), args.limit)} 条")
        for entry in selected[:args.limit]:
            location = entry.path + (f":{entry.line}" if entry.line else "")
            print(f"[{entry.kind}/{entry.origin}] {entry.name}  {location}\n  {entry.detail}")
        for kind, route in output["verify"].items():
            print(f"[验证 {kind}] {route}")
        for warning in warnings:
            print(warning)
    return 0 if selected or not query else 1


if __name__ == "__main__":
    sys.exit(main())
