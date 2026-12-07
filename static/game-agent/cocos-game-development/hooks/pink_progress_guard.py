"""Optional PinK guard against repeatedly reading an unchanged Cocos source range."""
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import stat
import sys
import time


MAX_BYTES = 2 * 1024 * 1024
WINDOW_SECONDS = 90
HISTORY_SECONDS = 600
MAX_COVERAGE_LINES = 300
DATABASE = "cocos-read-progress.sqlite3"
ASSET_TYPES = {".ts", ".js", ".tsx", ".scene", ".prefab", ".effect", ".mtl", ".chunk", ".meta"}
GUIDE = (".agents", "skills", "cocos-game-development")
DOCS_GUIDE = ("docs", "game-agent", "cocos-game-development")
REASON = ("同一文件的这个行范围已读过两次，已保存内容无变化。请使用前次结果定位问题；"
          "需要更多上下文时读取缺少的行，已有修复方案时编辑目标文件，再运行预览验证。")
COVERED_REASON = ("前面已读范围完整覆盖这次请求，最近也已回查过一次。请用已有内容检查具体报错；"
                  "如需要新的上下文，读取缺少的行，或编辑代码后运行预览。")


def digest(value):
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def read_range(data):
    if not isinstance(data, dict):
        return None
    keys = set(data) - {"filePath"}
    if keys == {"startLine", "endLine"}:
        start, end = data["startLine"], data["endLine"]
        if type(start) is int and type(end) is int and 1 <= start <= end:
            return ("lines", start, end)
    elif keys <= {"offset", "limit"}:
        start, limit = data.get("offset", 1), data.get("limit")
        if type(start) is int and start >= 1 and (
                "limit" not in data or (type(limit) is int and limit >= 1)):
            return ("offset", start, limit)
    return None


def source_info(project, data):
    region = read_range(data)
    if region is None or not isinstance(data.get("filePath"), str):
        return None
    path = Path(data["filePath"])
    if ".." in path.parts:
        return None
    try:
        relative = (project / path).relative_to(project)
    except ValueError:
        return None
    parts = relative.parts
    if not parts:
        return None
    asset = parts[0] == "assets" and relative.suffix.lower() in ASSET_TYPES
    guide = (parts[:3] in (GUIDE, DOCS_GUIDE) and (parts[3:] in (("SKILL.md",), ("GUIDE.md",)) or
             (parts[3:4] in (("references",), ("examples",)) and relative.suffix in {".md", ".ts"})))
    if not (asset or guide or parts == ("AGENTS.md",)):
        return None
    if any(part.startswith(".") for part in (parts[1:] if guide else parts)):
        return None
    target = project
    # Walk only this explicit path. Reject symlinks, Windows reparse points and hard links.
    for part in parts:
        target = target / part
        info = target.lstat()
        if stat.S_ISLNK(info.st_mode) or getattr(info, "st_file_attributes", 0) & 0x400:
            return None
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size > MAX_BYTES:
        return None
    path_key = digest(relative.as_posix())
    bounds = None
    if region[0] == "lines" and region[2] <= MAX_BYTES + 1 and region[2] - region[1] < MAX_COVERAGE_LINES:
        bounds = region[1:]
    return digest(json.dumps([relative.as_posix(), region])), target, file_stamp(info), path_key, bounds


def file_stamp(info):
    return digest(f"{info.st_dev},{info.st_ino},{info.st_size},{info.st_mtime_ns},{info.st_ctime_ns}")


def byte_signature(target, stamp, bounds=None):
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
    with os.fdopen(os.open(target, flags), "rb") as stream:
        opened = os.fstat(stream.fileno())
        if not stat.S_ISREG(opened.st_mode) or opened.st_nlink != 1 or file_stamp(opened) != stamp:
            return None
        content = stream.read(MAX_BYTES + 1)
        if file_stamp(os.fstat(stream.fileno())) != stamp or len(content) != opened.st_size or b"\0" in content:
            return None
    version = stamp + ":" + hashlib.sha256(content).hexdigest()
    if bounds:
        # Match the editor's CR/LF boundaries. Only credit complete UTF-8 lines.
        start, end = bounds
        try:
            text = content.decode("utf-8-sig")
        except UnicodeDecodeError:
            return version, None
        if not text.strip():
            return version, None
        lines = text.replace("\r\n", "\n").replace("\r", "\n").split("\n", end)
        end = min(end, len(lines))
        if start <= end and all(len(line.encode("utf-16-le")) <= 4000 for line in lines[start - 1:end]):
            return version, (start, end)
    return version, None


def state_file(project):
    temp = project / "temp"
    if temp.is_symlink() or temp.resolve() != temp:
        raise ValueError("linked state directory")
    temp.mkdir(exist_ok=True)
    database = temp / DATABASE
    for suffix in ("", "-journal", "-wal", "-shm"):
        path = Path(str(database) + suffix)
        try:
            info = path.lstat()
        except FileNotFoundError:
            continue
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise ValueError("linked state")
    try:
        os.close(os.open(database, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600))
    except FileExistsError:
        pass
    return database


def reset(db, session, now):
    db.execute("CREATE TABLE IF NOT EXISTS turns (s TEXT PRIMARY KEY, opened INTEGER NOT NULL)")
    db.execute("""CREATE TABLE IF NOT EXISTS pending
        (s TEXT REFERENCES turns(s) ON DELETE CASCADE, call TEXT, k TEXT, version TEXT, PRIMARY KEY(s,call))""")
    db.execute("""CREATE TABLE IF NOT EXISTS reads
        (s TEXT REFERENCES turns(s) ON DELETE CASCADE, k TEXT, version TEXT, hits INTEGER,
        last_read REAL, PRIMARY KEY(s,k))""")
    db.execute("DELETE FROM turns WHERE s=? OR opened<?", (session, now - 7 * 86400))
    db.execute("INSERT INTO turns VALUES (?,?)", (session, now))


def fully_covered(db, session, path_key, version, bounds, now):
    start, end = bounds
    rows = db.execute("""SELECT lo,hi FROM intervals WHERE s=? AND path=? AND version=?
        AND last_read>? AND last_read<=? AND lo<=? AND hi>=? ORDER BY lo""",
                      (session, path_key, version, now - HISTORY_SECONDS, now, end, start))
    for low, high in rows:
        if low > start:
            return False
        start = max(start, high + 1)
        if start > end:
            return True
    return False


def deny(reason):
    return {"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "deny",
                                   "permissionDecisionReason": reason}}


def observe(db, event, session, call, key, target, stamp, path_key, bounds, now, response):
    if not db.execute("SELECT 1 FROM turns WHERE s=?", (session,)).fetchone():
        return {}
    # A running session may already have counters created by the exact-range-only hook.
    db.execute("""CREATE TABLE IF NOT EXISTS intervals
        (s TEXT REFERENCES turns(s) ON DELETE CASCADE, path TEXT, version TEXT, lo INTEGER, hi INTEGER,
        last_read REAL, reviewed REAL, PRIMARY KEY(s,path,lo,hi))""")
    if event == "PostToolUse":
        pending = db.execute("SELECT version FROM pending WHERE s=? AND call=? AND k=?",
                             (session, call, key)).fetchone()
        # Older and first-time calls carry just the file stamp. A covered Pre adds its digest.
        if not pending or pending[0].partition(":")[0] != stamp:
            return {}
        db.execute("DELETE FROM pending WHERE s=? AND call=? AND k=?", (session, call, key))
        # A native successful read returns a PromptTsxPart, giving empty hook text.
        if response != "":
            return {}
        observed = byte_signature(target, stamp, bounds)
        if observed is None:
            return {}
        version, actual = observed
        db.execute("""INSERT INTO reads VALUES (?,?,?,1,?)
            ON CONFLICT(s,k) DO UPDATE SET hits=CASE WHEN version=excluded.version
            THEN min(2,hits+1) ELSE 1 END, version=excluded.version,
            last_read=excluded.last_read""", (session, key, version, now))
        if actual:
            reviewed = now if pending[0] == version else None
            db.execute("""INSERT INTO intervals VALUES (?,?,?,?,?,?,?)
                ON CONFLICT(s,path,lo,hi) DO UPDATE SET last_read=excluded.last_read,
                reviewed=CASE WHEN version=excluded.version THEN COALESCE(excluded.reviewed,reviewed)
                ELSE excluded.reviewed END, version=excluded.version""",
                       (session, path_key, version, *actual, now, reviewed))
        return {}
    row = db.execute("SELECT version,hits,last_read FROM reads WHERE s=? AND k=?",
                     (session, key)).fetchone()
    exact = row and row[1] >= 2 and 0 <= now - row[2] < WINDOW_SECONDS and row[0].startswith(stamp + ":")
    overlap = bounds and db.execute("""SELECT 1 FROM intervals WHERE s=? AND path=?
        AND version LIKE ? AND last_read>? AND last_read<=? AND lo<=? AND hi>=? LIMIT 1""",
        (session, path_key, stamp + ":%", now - HISTORY_SECONDS, now, bounds[1], bounds[0])).fetchone()
    pending_version = stamp
    if exact or overlap:
        observed = byte_signature(target, stamp)
        if observed:
            version, _ = observed
            if exact and row[0] == version:
                return deny(REASON)
            if overlap and fully_covered(db, session, path_key, version, bounds, now):
                if db.execute("""SELECT 1 FROM intervals WHERE s=? AND path=? AND version=?
                        AND reviewed>? AND reviewed<=? LIMIT 1""",
                        (session, path_key, version, now - WINDOW_SECONDS, now)).fetchone():
                    return deny(COVERED_REASON)
                pending_version = version
    db.execute("INSERT OR REPLACE INTO pending VALUES (?,?,?,?)", (session, call, key, pending_version))
    return {}


def handle(document, project, now=None):
    if not isinstance(document, dict):
        return {}
    event = document.get("hook_event_name")
    if event not in ("UserPromptSubmit", "PreToolUse", "PostToolUse"):
        return {}
    if event != "UserPromptSubmit" and document.get("tool_name") != "read_file":
        return {}
    try:
        session = document.get("session_id")
        if not isinstance(session, str) or not 0 < len(session) <= 1024:
            return {}
        project = project.resolve(strict=True)
        if (not document.get("cwd") or Path(document["cwd"]).resolve(strict=True) != project
                or not (project / "package.json").is_file() or not (project / "assets").is_dir()):
            return {}
        session = digest(session)
        if event != "UserPromptSubmit":
            call = document.get("tool_use_id")
            if not isinstance(call, str) or not 0 < len(call) <= 1024:
                return {}
            # A missing submit must never enable a guard, or create state during a read.
            if not (project / "temp" / DATABASE).is_file():
                return {}
            source = source_info(project, document.get("tool_input"))
            if not source:
                return {}
        now = time.time() if now is None else now
        db = sqlite3.connect(state_file(project), timeout=1)
        try:
            db.execute("PRAGMA trusted_schema=OFF")
            db.execute("PRAGMA foreign_keys=ON")
            with db:
                db.execute("BEGIN IMMEDIATE")
                if event == "UserPromptSubmit":
                    reset(db, session, now)
                    return {}
                return observe(db, event, session, digest(call), *source, now, document.get("tool_response"))
        finally:
            db.close()
    except (OSError, sqlite3.Error, ValueError, TypeError, RuntimeError, OverflowError):
        return {}


def main():
    raw = sys.stdin.buffer.read(MAX_BYTES + 1)
    try:
        doc = json.loads(raw) if len(raw) <= MAX_BYTES else None
        result = handle(doc, Path.cwd())
    except (ValueError, RecursionError, OSError):
        result = {}
    print(json.dumps(result))


if __name__ == "__main__":
    main()
