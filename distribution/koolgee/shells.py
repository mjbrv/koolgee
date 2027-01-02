"""The shells this computer has, for the Terminal button's "which shell?" menu.

JupyterLab's terminal starts one shell, set for the whole server (PowerShell on Windows,
`$SHELL` elsewhere). koolGee lets the learner pick:

- `GET <base_url>/koolgee/shells` lists the shells that are installed, and the shell of
  each terminal started here that is still running;
- `POST <base_url>/koolgee/terminal` with `{"shell": "<id>"}` starts a terminal with one.

Each such terminal opens in the course folder, with this Python's folders first on PATH,
so `python` and `pip` typed there are the ones the notebooks use.
"""
from __future__ import annotations

import asyncio
import json
import os
import shutil
import subprocess
import sys
import sysconfig
from dataclasses import dataclass
from pathlib import Path, PureWindowsPath

from jupyter_server.auth.decorator import authorized
from jupyter_server.base.handlers import APIHandler
from jupyter_server.utils import url_path_join
from tornado import web


@dataclass(frozen=True)
class Shell:
    id: str
    label: str
    argv: tuple[str, ...]


# Shells offered outside Windows, by file name. `$SHELL` is offered whatever it is.
POSIX_LABELS = {"zsh": "Zsh", "bash": "Bash", "fish": "Fish"}
# How long `wsl --list` may take before WSL is left off the list.
WSL_TIMEOUT = 5
# What WSL lists that is not a Linux for a person to work in: Docker's own.
WSL_NOT_FOR_PEOPLE = ("docker-desktop", "rancher-desktop")


def git_bash(env, which, is_file) -> str | None:
    """Git for Windows' bash.exe. Not `which("bash")`: on Windows that finds WSL's launcher."""
    candidates = []
    git = which("git.exe")
    if git:
        # ...\Git\cmd\git.exe, or ...\Git\mingw64\bin\git.exe
        parents = PureWindowsPath(git).parents
        candidates += [str(root / "bin" / "bash.exe") for root in list(parents)[1:3]]
    for name in ("ProgramFiles", "ProgramW6432", "ProgramFiles(x86)"):
        if env.get(name):
            candidates.append(str(PureWindowsPath(env[name]) / "Git" / "bin" / "bash.exe"))
    if env.get("LocalAppData"):
        candidates.append(
            str(PureWindowsPath(env["LocalAppData"]) / "Programs" / "Git" / "bin" / "bash.exe")
        )
    return next((path for path in candidates if is_file(path)), None)


def wsl_has_linux(wsl: str) -> bool:
    """True when WSL has a Linux installed. `wsl.exe` alone is on every Windows."""
    try:
        done = subprocess.run(
            [wsl, "--list", "--quiet"],
            capture_output=True,
            timeout=WSL_TIMEOUT,
            # No console window flashing up from the desktop app.
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
    except (OSError, subprocess.SubprocessError):
        return False
    return done.returncode == 0 and bool(linux_names(done.stdout))


def linux_names(listing: bytes) -> list[str]:
    """The Linux systems in the answer of `wsl --list --quiet` that a person can open."""
    # WSL answers in UTF-16, or in UTF-8 where WSL_UTF8 is set.
    text = listing.decode("utf-16-le" if b"\x00" in listing else "utf-8", errors="ignore")
    names = [line.strip("\ufeff \t\r") for line in text.splitlines()]
    return [name for name in names if name and not name.lower().startswith(WSL_NOT_FOR_PEOPLE)]


def windows_shells(env, which, is_file, has_linux=wsl_has_linux) -> list[Shell]:
    found = []
    powershell = which("powershell.exe")
    if powershell:
        found.append(Shell("powershell", "PowerShell", (powershell, "-NoLogo")))
    pwsh = which("pwsh.exe")
    if pwsh:
        found.append(Shell("pwsh", "PowerShell 7", (pwsh, "-NoLogo")))
    comspec = env.get("COMSPEC", "")
    cmd = comspec if comspec and is_file(comspec) else which("cmd.exe")
    if cmd:
        found.append(Shell("cmd", "Command Prompt", (cmd,)))
    bash = git_bash(env, which, is_file)
    if bash:
        found.append(Shell("gitbash", "Git Bash", (bash, "--login", "-i")))
    wsl = str(PureWindowsPath(env.get("SystemRoot") or r"C:\Windows") / "System32" / "wsl.exe")
    if is_file(wsl) and has_linux(wsl):
        found.append(Shell("wsl", "WSL (Linux)", (wsl,)))
    return found


def started_from_terminal() -> bool:
    """Whether koolGee was started from a terminal, not from a desktop icon or a hub."""
    try:
        return bool(sys.stdout and sys.stdout.isatty())
    except (AttributeError, ValueError):
        return False


def posix_shells(env, which, is_file, etc_shells: str = "", login: bool = False) -> list[Shell]:
    """The learner's own `$SHELL` first, then zsh, bash and fish from /etc/shells.

    `login` starts each as a login shell, which reads the learner's profile. That is
    for a koolGee not started from a terminal, where nothing has set PATH up yet.
    Started from a terminal, PATH is set up already, and a login shell would build
    it again (on a Mac, with the system's folders first), so `pip` would no longer
    be the notebooks'. Jupyter's own terminal follows the same rule.
    """
    own = env.get("SHELL", "")
    paths = [own] if own else []
    paths += [line.strip() for line in etc_shells.splitlines() if line.strip().startswith("/")]
    found: dict[str, Shell] = {}
    for path in paths:
        name = os.path.basename(path)
        if name in found or not is_file(path) or (path != own and name not in POSIX_LABELS):
            continue
        found[name] = Shell(name, POSIX_LABELS.get(name, name), (path, "-l") if login else (path,))
    if not found:
        sh = which("sh")
        if sh:
            found["sh"] = Shell("sh", "sh", (sh,))
    return list(found.values())


def find_shells() -> list[Shell]:
    """The shells installed here; the first one is the default."""
    if os.name == "nt":
        return windows_shells(os.environ, shutil.which, os.path.isfile)
    try:
        etc_shells = Path("/etc/shells").read_text(encoding="utf-8", errors="ignore")
    except OSError:
        etc_shells = ""
    return posix_shells(
        os.environ, shutil.which, os.path.isfile, etc_shells, login=not started_from_terminal()
    )


_found: list[Shell] | None = None


def installed(refresh: bool = False) -> list[Shell]:
    """`find_shells()`, looked up once per run: asking WSL takes a moment."""
    global _found
    if _found is None or refresh:
        _found = find_shells()
    return _found


def python_first(path: str, scripts: str | None = None, executable: str | None = None) -> str:
    """`path` (a PATH value) with this Python's folders moved to the front."""
    ours = []
    for folder in (scripts or sysconfig.get_path("scripts"), os.path.dirname(executable or sys.executable)):
        if folder and os.path.normcase(folder) not in map(os.path.normcase, ours):
            ours.append(folder)
    taken = {os.path.normcase(folder) for folder in ours}
    rest = [p for p in path.split(os.pathsep) if p and os.path.normcase(p) not in taken]
    return os.pathsep.join(ours + rest)


class ShellHandler(APIHandler):
    # Whoever may use terminals may use these.
    auth_resource = "terminals"

    @property
    def terminals(self):
        """The server's terminal manager, or None where terminals are turned off."""
        if not self.settings.get("terminals_available"):
            return None
        return self.settings.get("terminal_manager")


# The shell of each terminal started here: terminal name -> (shell id, the terminal).
_started: dict[str, tuple[str, object]] = {}


def started(manager) -> dict[str, str]:
    """The shell of each terminal started here that is still running, by terminal name."""
    running = getattr(manager, "terminals", {})
    for name in [n for n, (_, term) in _started.items() if running.get(n) is not term]:
        # Closed; its name may by now belong to a terminal that was not started here.
        del _started[name]
    return {name: shell for name, (shell, _) in _started.items()}


class ShellsHandler(ShellHandler):
    @web.authenticated
    @authorized
    async def get(self):
        manager = self.terminals
        found = []
        if manager is not None:
            found = await asyncio.get_running_loop().run_in_executor(None, installed)
        self.finish(
            json.dumps(
                {
                    "shells": [{"id": shell.id, "label": shell.label} for shell in found],
                    "default": found[0].id if found else None,
                    "terminals": started(manager) if manager is not None else {},
                }
            )
        )


class TerminalHandler(ShellHandler):
    @web.authenticated
    @authorized
    async def post(self):
        manager = self.terminals
        if manager is None:
            raise web.HTTPError(503, "Terminals are turned off here.")
        wanted = (self.get_json_body() or {}).get("shell")
        found = await asyncio.get_running_loop().run_in_executor(None, installed)
        shell = next((s for s in found if s.id == wanted), None)
        if shell is None:
            raise web.HTTPError(400, "That shell is not installed on this computer.")
        model = manager.create(
            shell_command=list(shell.argv),
            cwd=str(Path(self.settings["server_root_dir"]).expanduser()),
            extra_env={"PATH": python_first(os.environ.get("PATH", ""))},
        )
        name = model["name"]
        _started[name] = (shell.id, manager.terminals.get(name))
        self.finish(json.dumps({"name": name, "shell": shell.id, "label": shell.label}))


def shell_routes(base_url: str):
    return [
        (url_path_join(base_url, "koolgee", "shells"), ShellsHandler),
        (url_path_join(base_url, "koolgee", "terminal"), TerminalHandler),
    ]
