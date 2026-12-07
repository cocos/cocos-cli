#!/usr/bin/env python3
"""Install or explicitly upgrade the project-local Cocos game development skill."""
import argparse
import errno
import hashlib
import json
import os
from pathlib import Path, PurePosixPath, PureWindowsPath
import re
import shlex
import stat
import tempfile


PACKAGE = "cocos-game-development"
SKILL_PATH = ".agents/skills/" + PACKAGE
DOCS_PATH = "docs/game-agent/" + PACKAGE
RECEIPT = ".cocos-game-development-install.json"
HERE = Path(__file__).resolve().parent
PROJECT_RULE = """# Cocos 游戏开发

复用 PinK 本轮的 Cocos 开工回执；缺少回执时从工程根运行 `python3 .agents/skills/cocos-game-development/scripts/engine_update.py check`。
`CURRENT`、`DEFERRED` 直接开发。遇到具体能力问题时查[对应技能](.agents/skills/cocos-game-development/SKILL.md)。`FIRST`、`UPDATE`、`LEARNING` 按[增量学习](.agents/skills/cocos-game-development/references/updates.md)处理。
改动玩法后优先运行工程已有的试玩工具，实际操作玩家输入，按当前版本回执交付。缺少工具时按[实际预览和试玩](.agents/skills/cocos-game-development/references/delivery-playtest.md)执行。
"""


def digest(data):
    return hashlib.sha256(data).hexdigest()


def validate_hashes(files):
    if not isinstance(files, dict) or not files:
        raise ValueError("技能文件清单无效")
    for name, value in files.items():
        path = PurePosixPath(name)
        if (not path.parts or path.is_absolute() or ".." in path.parts or name != str(path)
                or "\\" in name or ":" in name or PureWindowsPath(name).drive
                or path.parts[0] == RECEIPT):
            raise ValueError(f"技能文件清单含不安全的路径：{name!r}")
        if not isinstance(value, str) or not re.fullmatch(r"[a-f0-9]{64}", value):
            raise ValueError(f"技能文件清单的 SHA256 无效：{name}")
    return files


def release_files(source):
    if source.is_symlink():
        raise ValueError(f"分发目录含符号链接：{source}")
    files = {}
    for folder, dirs, names in os.walk(source):
        dirs[:] = [name for name in dirs if name != "__pycache__"]
        for name in dirs + names:
            if (Path(folder) / name).is_symlink():
                raise ValueError(f"分发包内含符号链接：{Path(folder) / name}")
        for name in names:
            if name == ".DS_Store" or name.endswith((".pyc", ".pyo")):
                continue
            path = Path(folder) / name
            if not path.is_file():
                raise ValueError(f"分发包内含非常规文件：{path}")
            files[path.relative_to(source).as_posix()] = (path.read_bytes(), stat.S_IMODE(path.stat().st_mode))
    if "SKILL.md" not in files:
        raise ValueError(f"分发包缺少 SKILL.md：{source}")
    return files


def docs_text(text):
    return text.replace(SKILL_PATH + "/SKILL.md", DOCS_PATH + "/GUIDE.md").replace(SKILL_PATH, DOCS_PATH)


def docs_files(files):
    rendered = {}
    for name, (data, mode) in files.items():
        if name.endswith((".md", ".json")):
            data = docs_text(data.decode("utf-8")).encode("utf-8")
        rendered["GUIDE.md" if name == "SKILL.md" else name] = (data, mode)
    return rendered


def checked_path(root, relative):
    path = root
    for part in PurePosixPath(relative).parts:
        path = path / part
        if path.is_symlink():
            raise ValueError(f"目标含符号链接，停止安装：{path}")
    return path


def file_hash(path):
    if not path.exists():
        return None
    if not path.is_file():
        raise ValueError(f"目标路径已被其他类型占用：{path}")
    return digest(path.read_bytes())


def local_hash(root, name):
    dest = checked_path(root, name)
    parent = dest.parent
    while parent != root:
        if parent.exists() and not parent.is_dir():
            return "occupied"
        parent = parent.parent
    if dest.exists() and not dest.is_file():
        return "occupied"
    return file_hash(dest)


def receipt_bytes(hashes):
    record = {"format": 1, "skill": PACKAGE, "files": hashes}
    return (json.dumps(record, ensure_ascii=False, sort_keys=True, indent=2) + "\n").encode()


def write_file(path, data, mode, previous):
    """Prepare a complete blob, then publish it without replacing a newly occupied name."""
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, filename = tempfile.mkstemp(dir=path.parent)
    temporary = Path(filename)
    try:
        with os.fdopen(fd, "wb") as stream:
            stream.write(data)
        temporary.chmod(mode)
        if path.is_symlink() or file_hash(path) != previous:
            raise ValueError(f"文件在安装期间发生变化，保留现场；请重试：{path}")
        if previous is not None:
            os.replace(temporary, path)
        elif os.name == "nt":
            os.rename(temporary, path)  # Windows rename rejects an existing destination.
        else:
            try:
                os.link(temporary, path)
            except OSError as error:
                if error.errno not in (errno.ENOTSUP, errno.EOPNOTSUPP, errno.EPERM):
                    raise
                # FAT volumes may have no hard links. Reserve the free name
                # exclusively, then publish the complete prepared file.
                with path.open("xb"):
                    pass
                os.replace(temporary, path)
    finally:
        temporary.unlink(missing_ok=True)


def validate_project(project):
    project = project.resolve()
    metadata = json.loads((project / "package.json").read_text(encoding="utf-8"))
    if not isinstance(metadata, dict):
        raise ValueError("目标 package.json 无效")
    pink = metadata.get("pink")
    fresh_pink = isinstance(pink, dict) and pink.get("from") == "pink" and (project / "assets").is_dir()
    if not (fresh_pink or ((project / "settings").is_dir() and (metadata.get("creator") or pink))):
        raise ValueError("请指定含 settings/ 的 Cocos 游戏工程或已生成 assets/ 的 PinK 新工程")


def install(project, upgrade=False, pink_docs=False):
    project = project.resolve()
    validate_project(project)
    if pink_docs and os.path.lexists(project / SKILL_PATH):
        raise ValueError(f"工程已有 {SKILL_PATH}。请沿用现有安装，或由维护者先迁移该技能及引用它的入口和 Hook，再使用 --pink-docs。")
    if not pink_docs and os.path.lexists(project / DOCS_PATH / RECEIPT):
        raise ValueError("工程已有按需文档安装。继续原布局请传 --pink-docs，更新时加 --upgrade。")
    source = HERE / PACKAGE
    files = release_files(source)
    if pink_docs:
        files = docs_files(files)
    latest = validate_hashes({name: digest(data) for name, (data, _) in files.items()})
    target = checked_path(project, DOCS_PATH if pink_docs else SKILL_PATH)
    if not target.exists():
        target.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(dir=target.parent) as stage:
            prepared = Path(stage) / PACKAGE
            for name, (data, mode) in files.items():
                dest = prepared / name
                dest.parent.mkdir(parents=True, exist_ok=True)
                dest.write_bytes(data)
                dest.chmod(mode)
            (prepared / RECEIPT).write_bytes(receipt_bytes(latest))
            prepared.rename(target)
        print(f"已安装：{target}")
        return True
    if not target.is_dir():
        raise ValueError(f"技能目标已被占用：{target}")

    receipt = checked_path(target, RECEIPT)
    original_receipt = file_hash(receipt)
    if pink_docs and (original_receipt is None or os.path.lexists(target / "SKILL.md")):
        raise ValueError(f"现有文档目录含其他入口或缺少本安装器的清单，已保留：{target}。请由维护者核对后选择一个布局。")
    if original_receipt is not None:
        record = json.loads(receipt.read_text(encoding="utf-8"))
        if not isinstance(record, dict) or record.get("format") != 1 or record.get("skill") != PACKAGE:
            raise ValueError(f"已有安装清单无法识别，保留原文件：{receipt}")
        previous = validate_hashes(record.get("files"))
    else:
        previous = validate_hashes(json.loads((HERE / "previous-install.json").read_text(encoding="utf-8")))

    current = {name: local_hash(target, name) for name in files}
    if not upgrade:
        if current == latest:
            print(f"此版本的分发文件已经安装：{target}")
            return
        raise ValueError(f"目标已有不同内容。需要安全更新时显式传 --upgrade：{target}")
    if original_receipt is None and current != latest:
        if not any(local_hash(target, name) == sha for name, sha in previous.items()):
            raise ValueError(f"无法识别此同名技能的旧版分发文件，保留现有目录：{target}")
    if original_receipt is None:
        # Establish the trusted baseline before writing any legacy files. After an
        # interruption the last recognizable legacy file may already have changed.
        original_data = receipt_bytes(previous)
        write_file(receipt, original_data, 0o644, None)
        original_receipt = digest(original_data)

    updated = 0
    for name, (data, mode) in files.items():
        old = current[name]
        if old == latest[name]:
            continue
        if old != previous.get(name):
            state = "本地删除" if old is None else "本地修改或已有自定义文件"
            print(f"保留{state}：{name}")
            if name == ("GUIDE.md" if pink_docs else "SKILL.md"):
                local_entry = os.devnull if old is None else str(target / name)
                command = ["git", "diff", "--no-index", "--", local_entry, str(source / "SKILL.md")]
                print("请对比入口后另行征得维护者同意，再手动合并所需工作流：\n" + shlex.join(command))
            continue
        dest = checked_path(target, name)
        if old is not None:
            mode = stat.S_IMODE(dest.stat().st_mode)
        write_file(dest, data, mode, old)
        updated += 1

    # Keep retired names in the receipt so a later reintroduction respects local deletions.
    # Publish last. A retry accepts already-updated bytes and resumes from the old receipt.
    receipt_data = receipt_bytes({**previous, **latest})
    if digest(receipt_data) != original_receipt:
        write_file(receipt, receipt_data, 0o644, original_receipt)
    print(f"更新了 {updated} 个分发文件：{target}")


def project_entry(project, pink_docs=False):
    entry = project.resolve() / "AGENTS.md"
    rule = docs_text(PROJECT_RULE) if pink_docs else PROJECT_RULE
    try:
        with entry.open("x", encoding="utf-8") as stream:
            stream.write(rule)
    except FileExistsError:
        if not entry.is_symlink() and entry.is_file() and entry.read_bytes() == rule.encode("utf-8"):
            return
        print(f"已有项目入口，保留原文件或链接：{entry}\n需维护者另行同意，方可加入以下路由：\n{rule}")
    else:
        print(f"已创建项目任务入口：{entry}")


def pink_startup_hook(project, pink_docs=True):
    hooks = checked_path(project.resolve(), ".github/hooks")
    target = hooks / "cocos-game-development-startup.json"
    template = HERE / PACKAGE / "hooks/pink-startup-hooks.json"
    rule = template.read_text(encoding="utf-8")
    data = (docs_text(rule) if pink_docs else rule).encode("utf-8")
    if os.path.lexists(target):
        if not target.is_symlink() and target.is_file() and target.read_bytes() == data:
            return
        print(f"已有同名 Hook，已保留：{target}。请按已安装的 hooks/pink-startup-hooks.json 合并开工命令。")
        return
    for existing in sorted(hooks.glob("*.json")):
        if existing.is_symlink() or not existing.is_file() or b"pink_startup_check.py" in existing.read_bytes():
            print(f"请核对现有 Hook {existing}，按已安装的 hooks/pink-startup-hooks.json 保留一条开工命令。")
            return
    write_file(target, data, 0o644, None)
    print(f"已创建 PinK 开工 Hook：{target}。PinK 工作区启用 chat.useHooks 后生效。")


def pink_playtest(project, pink_docs=True):
    root = project.resolve()
    client = checked_path(root, "bench-preview.py")
    if not client.is_file():
        raise ValueError("请先在游戏根放入维护者提供的真实试玩客户端 bench-preview.py，再启用 --pink-playtest。")
    hooks = checked_path(root, ".github/hooks")
    target = checked_path(root, ".github/hooks/cocos-game-development-preview.json")
    pin = checked_path(root, ".cocos-agent/preview-client.sha256")
    runner = (DOCS_PATH if pink_docs else SKILL_PATH) + "/hooks/pink_delivery_stop.py --project-preview"
    config = {"hooks": {name: [{"type": "command", "command": "python3 " + runner, "windows": "py -3 " + runner,
                               "cwd": ".", "timeout": timeout}] for name, timeout in (("UserPromptSubmit", 75), ("Stop", 570))}}
    data = (json.dumps(config, ensure_ascii=False, indent=2) + "\n").encode()
    if target.exists() and (not target.is_file() or target.read_bytes() != data):
        raise ValueError(f"保留已有的试玩 Hook {target}。请由维护者核对并合并配置。")
    for existing in sorted(hooks.glob("*.json")):
        if existing != target and (existing.is_symlink() or not existing.is_file() or b"pink_delivery_stop.py" in existing.read_bytes()):
            raise ValueError(f"请维护者核对 {existing} 并选择一套交付检查，已有文件保留。")
    pin_data = (digest(client.read_bytes()) + "\n").encode()
    if pin.exists() and pin.read_bytes() != pin_data:
        raise ValueError(f"试玩客户端与原登记不一致，请核对变更后移除 {pin} 并重新执行 --pink-playtest。")
    if not pin.exists():
        write_file(pin, pin_data, 0o644, None)
    if not target.exists():
        write_file(target, data, 0o644, None)
    print(f"已登记 {client.name} 并接入项目试玩 Hook，PinK 工作区启用 chat.useHooks 后生效。")
    pink_feedback(root, pink_docs)


def pink_feedback(root, pink_docs=True):
    hooks = checked_path(root, ".github/hooks")
    feedback = checked_path(root, ".github/hooks/cocos-game-preview-feedback.json")
    listener = (DOCS_PATH if pink_docs else SKILL_PATH) + "/hooks/pink_preview_feedback.py"
    command = {"type":"command", "command":"python3 -B " + listener, "windows":"py -3 -B " + listener, "cwd":".", "timeout":5}
    config = {"hooks": {event:[command] for event in ("PreToolUse","PostToolUse")}}
    data = (json.dumps(config,ensure_ascii=False,indent=2) + "\n").encode()
    if feedback.exists():
        if not feedback.is_file() or feedback.read_bytes() != data:
            print(f"保留已有 {feedback}。直接运行试玩命令的首错指引请按 hooks/pink-command-stop.md 合并。")
    elif any(path.is_file() and not path.is_symlink() and b"pink_preview_feedback.py" in path.read_bytes()
             for path in hooks.glob("*.json")):
        print("保留已有直接试玩反馈 Hook，请核对其 PreToolUse 和 PostToolUse 配置。")
    else:
        write_file(feedback,data,0o644,None)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("project", type=Path, help="目标 Cocos 游戏工程")
    parser.add_argument("--upgrade", action="store_true", help="更新可确认未被游戏修改的分发文件")
    parser.add_argument("--project-entry", action="store_true", help="仅在没有 AGENTS.md 时创建项目任务入口")
    parser.add_argument("--pink-docs", action="store_true", help="安装按需文档、根项目入口和 PinK 开工 Hook")
    parser.add_argument("--pink-playtest", action="store_true", help="配合 --pink-docs 登记工程已提供的真实浏览器试玩客户端并启用交付检查")
    args = parser.parse_args()
    if args.pink_playtest and not args.pink_docs:
        parser.error("--pink-playtest 需要 --pink-docs")
    try:
        created = install(args.project, args.upgrade, args.pink_docs)
        configure_docs = args.pink_docs and (created or not args.upgrade)
        if args.project_entry or configure_docs:
            project_entry(args.project, args.pink_docs)
        if configure_docs:
            pink_startup_hook(args.project)
        if args.pink_playtest:
            pink_playtest(args.project)
    except (OSError, ValueError) as error:
        parser.exit(1, f"{error}\n")
