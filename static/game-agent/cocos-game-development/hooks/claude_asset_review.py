"""Emit one optional PostToolUse reminder for relevant Cocos asset edits."""
import json
import os
from pathlib import Path
import sys


GUIDANCE = {
    ".scene": "重新打开场景，按稳定 ID 读回改动节点的父子关系、组件与资源引用。",
    ".prefab": "重新加载 Prefab，并用一个实例核对根节点、组件和实例覆盖。",
    ".meta": "核对资源与 .meta 成对存在或成对移除；移动资源时保留 UUID，并复查引用方。",
}


def asset_guidance(event, project):
    if not isinstance(event, dict) or event.get("hook_event_name") != "PostToolUse":
        return ""
    if not project or not Path(project).is_absolute():
        return ""

    tool = event.get("tool_name")
    result = event.get("tool_response")
    if tool in ("Write", "Edit", "MultiEdit"):
        args = event.get("tool_input")
        if not isinstance(args, dict) or isinstance(result, str):
            return ""
        paths = [args.get("file_path")]
    elif tool == "Bash" and isinstance(result, dict):
        diff = result.get("bashEditDiff")
        if not isinstance(diff, dict) or not isinstance(diff.get("changedFiles"), list):
            return ""
        paths = diff["changedFiles"]
    else:
        return ""

    assets = Path(project).resolve() / "assets"
    if not assets.is_dir() or assets.is_symlink():
        return ""
    kinds = set()
    for raw in paths:
        if not isinstance(raw, str) or not raw:
            continue
        path = Path(raw)
        if path.suffix.lower() not in GUIDANCE or not path.is_absolute():
            continue
        try:
            path.resolve().relative_to(assets)
        except (OSError, RuntimeError, ValueError):
            continue
        kinds.add(path.suffix.lower())
    return "".join(hint for kind, hint in GUIDANCE.items() if kind in kinds)


def main():
    try:
        event = json.load(sys.stdin)
        message = asset_guidance(event, os.environ.get("CLAUDE_PROJECT_DIR"))
    except (OSError, RuntimeError, ValueError):
        return
    if message:
        output = {"hookEventName": "PostToolUse", "additionalContext": message}
        print(json.dumps({"hookSpecificOutput": output}, ensure_ascii=False))


if __name__ == "__main__":
    main()
