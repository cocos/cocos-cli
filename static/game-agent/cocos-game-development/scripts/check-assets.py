#!/usr/bin/env python3
"""Check Cocos source assets in the Git index. Run from the game project root."""
import argparse
import json
import os
from pathlib import Path
import subprocess
import sys


PAIRED = {".scene", ".prefab", ".effect", ".mtl", ".ts", ".anim", ".png",
          ".jpg", ".jpeg", ".fbx", ".gltf", ".glb", ".mp3", ".wav"}


def git(project, *args):
    return subprocess.check_output(["git", "-C", str(project), *args])


def paths(project, *args):
    return {os.fsdecode(name) for name in git(project, *args).split(b"\0") if name}


def check_references(items):
    pending = list(items)
    while pending:
        value = pending.pop()
        if isinstance(value, dict):
            if set(value) == {"__id__"}:
                index = value["__id__"]
                if type(index) is not int or not 0 <= index < len(items):
                    raise ValueError(f"局部对象引用 {index!r} 超出序列化对象表范围，重新导入并检查引用")
            else:
                pending.extend(value.values())
        elif isinstance(value, list):
            pending.extend(value)


def check(project):
    changed = paths(project, "diff", "--cached", "--relative", "--no-renames", "--name-only", "-z", "--", "assets")
    tracked = paths(project, "ls-files", "--cached", "-z", "--", "assets")
    issues = []
    for path in sorted(changed):
        asset = path[:-5] if path.endswith(".meta") else path
        suffix = Path(asset).suffix.lower()
        if suffix in PAIRED and (asset in tracked) != (asset + ".meta" in tracked):
            issues.append(f"{asset} 与其 .meta 未成对进入暂存区；先完成导入或同步移动/删除")
        if path not in tracked or not path.endswith((".meta", ".scene", ".prefab")):
            continue
        raw = git(project, "cat-file", "blob", ":./" + path)
        if raw.startswith(b"version https://git-lfs.github.com/spec/v1\n"):
            print(f"跳过 LFS 指针内容：{path}")
            continue
        try:
            data = json.loads(raw.decode("utf-8-sig"))
            if path.endswith(".meta"):
                if not isinstance(data, dict) or not isinstance(data.get("uuid"), str) or not data["uuid"].strip():
                    raise ValueError("缺少非空 uuid，请用项目导入器检查 meta")
            elif isinstance(data, list):
                check_references(data)
        except (UnicodeError, ValueError) as error:
            issues.append(f"{path}：{error}")
    for issue in dict.fromkeys(issues):
        print(issue, file=sys.stderr)
    print(f"检查了 assets/ 下 {len(changed)} 个暂存路径")
    return int(bool(issues))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--project", type=Path, default=Path.cwd(), help="游戏工程路径")
    args = parser.parse_args()
    sys.exit(check(args.project))
