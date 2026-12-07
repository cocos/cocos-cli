"""Read the advertised tip of an explicitly watched source's current upstream."""
import hashlib
import math
import os
from pathlib import Path
import re
import subprocess
import time


OID = re.compile(rb"(?:[a-f0-9]{40}|[a-f0-9]{64})")
ERRORS = {
    "unavailable": "查询超时或远端不可访问，请核对网络和本机已有的访问权限",
    "missing": "远端没有公布当前跟踪分支",
    "invalid": "远端返回的跟踪分支信息不完整",
}


def git(root, *args, remote=False):
    env = {**os.environ, "GIT_TERMINAL_PROMPT": "0", "GCM_INTERACTIVE": "never",
           "GIT_ASKPASS": "", "SSH_ASKPASS": "", "SSH_ASKPASS_REQUIRE": "never",
           "GIT_NO_LAZY_FETCH": "1", "GIT_OPTIONAL_LOCKS": "0"}
    for key in list(env):
        if key.startswith("GIT_TRACE") or key == "GIT_CURL_VERBOSE":
            del env[key]
    options = []
    if remote:
        env["GIT_SSH_COMMAND"] = "ssh -o BatchMode=yes -o StrictHostKeyChecking=yes -o UpdateHostKeys=no -o ConnectTimeout=5"
        options = ["-c", "credential.interactive=false", "-c", "core.askPass=",
                   "-c", "protocol.allow=never"]
        for protocol in ("file", "ssh", "https", "http", "git"):
            options.extend(["-c", f"protocol.{protocol}.allow=always"])
    try:
        return subprocess.run(["git", "-C", str(root), *options, *args], env=env,
                              stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                              stderr=subprocess.DEVNULL, timeout=8 if remote else 4, check=False)
    except (OSError, subprocess.TimeoutExpired):
        return None


def output(root, *args):
    result = git(root, *args)
    return result.stdout.rstrip(b"\n") if result is not None and result.returncode == 0 else b""


def tracking(root):
    top = output(root, "rev-parse", "--show-toplevel")
    if not top or Path(os.fsdecode(top)).resolve() != root:
        raise ValueError("当前来源没有独立的 Git 工作树")
    branch = output(root, "symbolic-ref", "--quiet", "HEAD")
    if not branch.startswith(b"refs/heads/"):
        raise ValueError("当前来源没有检出本地分支")
    fmt = "%(objectname)%00%(upstream:remotename)%00%(upstream:remoteref)"
    parts = output(root, "for-each-ref", "--format=" + fmt, os.fsdecode(branch)).split(b"\0")
    if (len(parts) != 3 or not OID.fullmatch(parts[0]) or parts[1] in (b"", b".")
            or not parts[2].startswith(b"refs/heads/")):
        raise ValueError("当前分支没有跟踪远端分支")
    head, remote, ref = parts
    url = output(root, "remote", "get-url", "--", os.fsdecode(remote))
    if not url:
        raise ValueError("无法解析跟踪分支的 Git 远端")
    # Store only a digest; URLs may contain credentials. Include the local branch
    # because a branch switch is a new watch context even when it tracks the same ref.
    key = hashlib.sha256(b"\0".join((os.fsencode(root), branch, remote, ref, url))).hexdigest()
    return head.decode(), os.fsdecode(remote), os.fsdecode(ref), key


def query(root, remote, ref):
    result = git(root, "ls-remote", "--refs", "--exit-code", "--", remote, ref, remote=True)
    if result is None or result.returncode not in (0, 2):
        return {"error": "unavailable"}
    if result.returncode == 2:
        return {"error": "missing"}
    for line in result.stdout.splitlines():
        oid, _, name = line.partition(b"\t")
        if name == os.fsencode(ref) and OID.fullmatch(oid):
            return {"id": oid.decode()}
    return {"error": "invalid"}


def inspect_upstream(sources, settings, previous, now=None):
    """Return JSON-compatible cache and REMOTE / UNAVAILABLE notices for opted-in sources."""
    now = time.time() if now is None else now
    cache, notices = {}, []
    for source in ("engine", "cli"):
        if source not in settings:
            continue
        def unavailable(reason):
            notices.append({"source": source, "status": "UNAVAILABLE", "reason": reason})
        config = settings[source]
        interval = config.get("interval") if isinstance(config, dict) else None
        if type(interval) is not int or interval <= 0:
            unavailable("远端检查间隔须为正整数秒")
            continue
        root_name = sources.get(source, {}).get("root")
        if not root_name:
            unavailable("尚未定位到已配置的来源")
            continue
        try:
            root = Path(root_name).resolve()
            head, remote, ref, key = tracking(root)
        except (OSError, RuntimeError):
            unavailable("无法读取当前来源的工作树")
            continue
        except ValueError as error:
            unavailable(str(error))
            continue
        item = previous.get(source, {})
        stamp = item.get("checked") if isinstance(item, dict) else None
        valid_tip = isinstance(item, dict) and isinstance(item.get("id"), str) and re.fullmatch(
            r"(?:[0-9a-f]{40}|[0-9a-f]{64})", item["id"])
        valid_error = isinstance(item, dict) and isinstance(item.get("error"), str) and item["error"] in ERRORS
        fresh = (isinstance(stamp, (float, int)) and math.isfinite(stamp)
                 and 0 <= now - stamp < interval and item.get("key") == key
                 and (valid_error if "error" in item else valid_tip))
        if not fresh:
            item = {"key": key, "checked": now, **query(root, remote, ref)}
        cache[source] = item
        if "error" in item:
            unavailable(ERRORS[item["error"]])
        elif head != item["id"]:
            # An unfetched or divergent tip is a difference. A locally known
            # ancestor of HEAD is already included, even if HEAD has extra commits.
            known = git(root, "cat-file", "-e", item["id"])
            if known is None or known.returncode not in (0, 1):
                unavailable("无法检查本地提交历史")
                continue
            if known.returncode == 0:
                ancestor = git(root, "merge-base", "--is-ancestor", item["id"], head)
                if ancestor is None or ancestor.returncode not in (0, 1):
                    unavailable("无法检查本地提交历史")
                    continue
                if ancestor.returncode == 0:
                    continue
            notices.append({"source": source, "status": "REMOTE", "id": item["id"]})
    return cache, notices
