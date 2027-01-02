"""The Terminal button's server side: which shells are installed, and starting one."""
import asyncio
import json
import os

import pytest
from tornado.httpclient import HTTPClientError

from koolgee import shells
from koolgee.shells import Shell

pytest_plugins = ["pytest_jupyter.jupyter_server"]

GIT = r"C:\Program Files\Git"
WINDOWS = {
    "powershell.exe": r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe",
    "cmd.exe": r"C:\Windows\System32\cmd.exe",
    "git.exe": GIT + r"\cmd\git.exe",
}
WSL = r"C:\Windows\System32\wsl.exe"


def windows(programs=WINDOWS, files=(), env=None, linux=False):
    files = set(files)
    return shells.windows_shells(
        {"SystemRoot": r"C:\Windows", **(env or {})},
        programs.get,
        lambda path: path in files,
        lambda wsl: linux,
    )


def test_windows_lists_what_is_installed_with_powershell_first():
    found = windows(files={GIT + r"\bin\bash.exe"})
    assert [(s.id, s.label) for s in found] == [
        ("powershell", "PowerShell"),
        ("cmd", "Command Prompt"),
        ("gitbash", "Git Bash"),
    ]
    assert found[2].argv == (GIT + r"\bin\bash.exe", "--login", "-i")


def test_windows_without_git_or_linux_has_no_bash():
    assert [s.id for s in windows(files={WSL})] == ["powershell", "cmd"]


def test_wsl_is_listed_only_with_a_linux_installed():
    assert [s.id for s in windows(files={WSL}, linux=True)][-1] == "wsl"


def test_git_bash_is_found_from_a_git_deeper_in_its_folder():
    programs = {**WINDOWS, "git.exe": GIT + r"\mingw64\bin\git.exe"}
    assert "gitbash" in [s.id for s in windows(programs, files={GIT + r"\bin\bash.exe"})]


def test_git_bash_is_found_in_program_files_without_git_on_path():
    programs = {k: v for k, v in WINDOWS.items() if k != "git.exe"}
    found = windows(programs, files={GIT + r"\bin\bash.exe"}, env={"ProgramFiles": r"C:\Program Files"})
    assert "gitbash" in [s.id for s in found]


def test_powershell_7_and_comspec():
    programs = {**WINDOWS, "pwsh.exe": r"C:\Program Files\PowerShell\7\pwsh.exe"}
    found = windows(programs, files={r"D:\tools\cmd.exe"}, env={"COMSPEC": r"D:\tools\cmd.exe"})
    assert [s.id for s in found] == ["powershell", "pwsh", "cmd"]
    assert found[2].argv == (r"D:\tools\cmd.exe",)


ETC_SHELLS = "# List of acceptable shells\n\n/bin/bash\n/bin/csh\n/bin/sh\n/bin/zsh\n/usr/local/bin/fish\n"


def posix(env, files, etc_shells=ETC_SHELLS, login=False):
    return shells.posix_shells(
        env, {"sh": "/bin/sh"}.get, lambda path: path in set(files), etc_shells, login
    )


def test_mac_lists_the_learners_shell_first_then_the_others():
    found = posix({"SHELL": "/bin/zsh"}, {"/bin/zsh", "/bin/bash", "/bin/csh", "/bin/sh"})
    assert [(s.id, s.label) for s in found] == [("zsh", "Zsh"), ("bash", "Bash")]
    # Started from a terminal: PATH is set up, and a login shell would build it again.
    assert found[0].argv == ("/bin/zsh",)


def test_a_koolgee_not_started_from_a_terminal_opens_login_shells():
    found = posix({"SHELL": "/bin/zsh"}, {"/bin/zsh", "/bin/bash"}, login=True)
    assert [s.argv for s in found] == [("/bin/zsh", "-l"), ("/bin/bash", "-l")]


def test_docker_alone_is_not_a_linux_to_open():
    utf16 = lambda text: text.encode("utf-16-le")
    assert shells.linux_names(utf16("docker-desktop\r\ndocker-desktop-data\r\n")) == []
    assert shells.linux_names(utf16("Ubuntu\r\ndocker-desktop\r\n")) == ["Ubuntu"]
    assert shells.linux_names(utf16("rancher-desktop\r\nUbuntu-24.04\r\n")) == ["Ubuntu-24.04"]
    # WSL_UTF8=1 makes WSL answer in UTF-8.
    assert shells.linux_names(b"Debian\n") == ["Debian"]
    assert shells.linux_names(b"") == []


def test_an_unusual_login_shell_is_still_offered():
    found = posix({"SHELL": "/bin/csh"}, {"/bin/csh", "/bin/bash"})
    assert [(s.id, s.label) for s in found] == [("csh", "csh"), ("bash", "Bash")]


def test_the_same_shell_in_two_places_is_listed_once():
    found = posix({"SHELL": "/usr/bin/bash"}, {"/usr/bin/bash", "/bin/bash"})
    assert [s.argv[0] for s in found] == ["/usr/bin/bash"]


def test_plain_sh_when_nothing_else_is_there():
    assert [s.id for s in posix({}, set(), etc_shells="")] == ["sh"]


def test_this_pythons_folders_go_first_on_path():
    sep = os.pathsep
    path = sep.join(["/usr/bin", "/env/bin", "/bin"])
    assert shells.python_first(path, "/env/bin", "/env/bin/python") == sep.join(
        ["/env/bin", "/usr/bin", "/bin"]
    )
    # The Windows installer's Python sits beside its Scripts folder, not inside it.
    assert shells.python_first("/usr/bin", "/app/Scripts", "/app/python.exe") == sep.join(
        ["/app/Scripts", "/app", "/usr/bin"]
    )


def test_routes():
    assert [path for path, _ in shells.shell_routes("/base/")] == [
        "/base/koolgee/shells",
        "/base/koolgee/terminal",
    ]


# ----- Through the running server -----


@pytest.fixture
def jp_server_config():
    return {"ServerApp": {"jpserver_extensions": {"koolgee": True, "jupyter_server_terminals": True}}}


@pytest.fixture
def two_shells(monkeypatch):
    """The computer's real default shell, offered under two names."""
    real = shells.find_shells()[0]
    found = [Shell("first", "First", real.argv), Shell("second", "Second", real.argv)]
    monkeypatch.setattr(shells, "_found", found)
    return found


async def test_shells_are_listed_with_the_default(jp_fetch, two_shells):
    answer = json.loads((await jp_fetch("koolgee", "shells")).body)
    assert answer == {
        "shells": [{"id": "first", "label": "First"}, {"id": "second", "label": "Second"}],
        "default": "first",
        "terminals": {},
    }


async def test_a_terminal_starts_with_the_chosen_shell(jp_fetch, jp_root_dir, two_shells, monkeypatch):
    from jupyter_server_terminals.terminalmanager import TerminalManager

    made = {}
    original = TerminalManager.create

    def spy(self, **kwargs):
        made.update(kwargs)
        return original(self, **kwargs)

    monkeypatch.setattr(TerminalManager, "create", spy)

    response = await jp_fetch(
        "koolgee", "terminal", method="POST", body=json.dumps({"shell": "second"})
    )
    answer = json.loads(response.body)
    assert answer["shell"] == "second" and answer["label"] == "Second"
    assert made["shell_command"] == list(two_shells[1].argv)
    assert os.path.samefile(made["cwd"], jp_root_dir)
    # This Python's own folder leads the terminal's PATH.
    assert made["extra_env"]["PATH"] == shells.python_first(os.environ.get("PATH", ""))

    running = json.loads((await jp_fetch("api", "terminals")).body)
    assert [t["name"] for t in running] == [answer["name"]]
    # The page asks which shell each terminal has, to name its tab after a reload.
    listed = json.loads((await jp_fetch("koolgee", "shells")).body)
    assert listed["terminals"] == {answer["name"]: "second"}

    await jp_fetch("api", "terminals", answer["name"], method="DELETE")
    # The server drops a terminal a moment after its shell has ended.
    for _ in range(50):
        listed = json.loads((await jp_fetch("koolgee", "shells")).body)
        if not listed["terminals"]:
            break
        await asyncio.sleep(0.1)
    assert listed["terminals"] == {}


async def test_an_unknown_shell_is_refused(jp_fetch, two_shells):
    with pytest.raises(HTTPClientError) as error:
        await jp_fetch("koolgee", "terminal", method="POST", body=json.dumps({"shell": "nope"}))
    assert error.value.code == 400
    assert json.loads((await jp_fetch("api", "terminals")).body) == []
