"""Ask Gee on the learner's computer: where the sign-in is kept and what the server answers."""
import json
import os
import stat

import pytest

from koolgee import gee

pytest_plugins = ["pytest_jupyter.jupyter_server"]


@pytest.fixture
def jp_server_config():
    return {"ServerApp": {"jpserver_extensions": {"koolgee": True}}}


@pytest.fixture
def gee_home(tmp_path, monkeypatch):
    monkeypatch.setenv("KOOLGEE_HOME", str(tmp_path))
    monkeypatch.setenv("KOOLGEE_GEE_URL", "https://gee.example.test/")
    return tmp_path


def test_service_url_comes_from_the_environment(gee_home, monkeypatch):
    assert gee.service_url() == "https://gee.example.test"
    monkeypatch.delenv("KOOLGEE_GEE_URL")
    assert gee.service_url() == gee.DEFAULT_SERVICE_URL


def test_token_is_kept_for_the_service_it_came_from(gee_home, monkeypatch):
    assert gee.read_token() == ""
    gee.write_token("secret-token")
    saved = json.loads((gee_home / gee.ACCOUNT_FILE).read_text(encoding="utf-8"))
    assert saved == {"service": "https://gee.example.test", "token": "secret-token"}
    assert gee.read_token() == "secret-token"
    # Another service must never be sent this one's token.
    monkeypatch.setenv("KOOLGEE_GEE_URL", "https://other.example.test")
    assert gee.read_token() == ""
    monkeypatch.setenv("KOOLGEE_GEE_URL", "https://gee.example.test")
    gee.forget_token()
    assert gee.read_token() == ""
    gee.forget_token()  # nothing to forget is fine


def test_the_saved_sign_in_is_for_this_user_only(gee_home):
    file = gee_home / gee.ACCOUNT_FILE
    # A file an older version left open to others, with more in it than the new one.
    file.write_text("x" * 500, encoding="utf-8")
    file.chmod(0o644)
    gee.write_token("t")
    assert json.loads(file.read_text(encoding="utf-8"))["token"] == "t"
    if os.name == "posix":
        assert stat.S_IMODE(file.stat().st_mode) == 0o600


def test_a_damaged_account_file_reads_as_signed_out(gee_home):
    (gee_home / gee.ACCOUNT_FILE).write_text("not json", encoding="utf-8")
    assert gee.read_token() == ""
    (gee_home / gee.ACCOUNT_FILE).write_text('["a list"]', encoding="utf-8")
    assert gee.read_token() == ""


def test_routes():
    paths = [path for path, _ in gee.gee_routes("/base/")]
    assert paths[:6] == [
        f"/base/koolgee/gee/{name}" for name in ("status", "signup", "login", "logout", "chat", "chats")
    ]
    # One saved chat, by its id.
    assert paths[6].startswith("/base/koolgee/gee/chats/(") and len(paths) == 7


async def test_status_says_not_set_up_without_a_service(jp_fetch, tmp_path, monkeypatch):
    monkeypatch.setenv("KOOLGEE_HOME", str(tmp_path))
    monkeypatch.delenv("KOOLGEE_GEE_URL", raising=False)
    monkeypatch.setattr(gee, "DEFAULT_SERVICE_URL", "")
    response = await jp_fetch("koolgee", "gee", "status")
    assert json.loads(response.body) == {"configured": False, "signedIn": False}


async def test_status_says_signed_out_without_a_token(jp_fetch, gee_home):
    response = await jp_fetch("koolgee", "gee", "status")
    assert json.loads(response.body) == {"configured": True, "signedIn": False}


async def test_chat_needs_a_sign_in(jp_fetch, gee_home):
    from tornado.httpclient import HTTPClientError

    with pytest.raises(HTTPClientError) as error:
        await jp_fetch("koolgee", "gee", "chat", method="POST", body="{}")
    assert error.value.code == 401


# ---- the bridge to the service, with the service played by the test -----------


class Answer:
    """What `gee.open_url` gives back: a response that is read in pieces."""

    def __init__(self, status, body=b"", pieces=None):
        self.status = status
        self.pieces = list(pieces) if pieces is not None else ([body] if body else [])
        self.closed = False

    def read(self, most=-1):
        data, self.pieces = b"".join(self.pieces), []
        return data

    def read1(self, most=-1):
        return self.pieces.pop(0) if self.pieces else b""

    def close(self):
        self.closed = True

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.close()


def play_service(monkeypatch, handler):
    seen = []

    def open_url(method, url, headers, body, timeout):
        seen.append({"method": method, "url": url, "headers": headers, "body": body})
        return handler()

    monkeypatch.setattr(gee, "open_url", open_url)
    return seen


def down():
    raise OSError("no route")


async def test_sign_in_keeps_the_token_here(jp_fetch, gee_home, monkeypatch):
    answer = json.dumps({"token": "secret", "user": {"email": "a@b.co"}}).encode()
    seen = play_service(monkeypatch, lambda: Answer(200, answer))
    response = await jp_fetch(
        "koolgee", "gee", "login", method="POST", body=json.dumps({"email": "a@b.co", "password": "pw"})
    )
    assert json.loads(response.body) == {"configured": True, "signedIn": True, "user": {"email": "a@b.co"}}
    assert gee.read_token() == "secret"
    assert seen[0]["url"] == "https://gee.example.test/v1/login"
    assert json.loads(seen[0]["body"]) == {"email": "a@b.co", "password": "pw"}


async def test_a_refused_sign_in_is_passed_on(jp_fetch, gee_home, monkeypatch):
    from tornado.httpclient import HTTPClientError

    refusal = {"error": {"code": "bad_login", "message": "That email and password do not match."}}
    play_service(monkeypatch, lambda: Answer(401, json.dumps(refusal).encode()))
    with pytest.raises(HTTPClientError) as error:
        await jp_fetch("koolgee", "gee", "login", method="POST", body="{}")
    assert error.value.code == 401
    assert json.loads(error.value.response.body) == refusal
    assert gee.read_token() == ""


async def test_status_when_the_service_cannot_be_reached(jp_fetch, gee_home, monkeypatch):
    play_service(monkeypatch, down)
    gee.write_token("t")
    status = json.loads((await jp_fetch("koolgee", "gee", "status")).body)
    assert status["signedIn"] is True and status["offline"] is True
    assert gee.read_token() == "t"


async def test_chat_passes_the_reply_on_as_it_is_written(jp_fetch, gee_home, monkeypatch):
    pieces = [b": keep-alive\n\n", b'data: {"type":"text","text":"hi"}\n\n', b'data: {"type":"message"}\n\n']
    answer = Answer(200, pieces=pieces)
    seen = play_service(monkeypatch, lambda: answer)
    gee.write_token("t")
    response = await jp_fetch("koolgee", "gee", "chat", method="POST", body='{"model":"mock","messages":[]}')
    assert response.body == b"".join(pieces)
    assert response.headers["Content-Type"].startswith("text/event-stream")
    assert seen[0]["headers"]["Authorization"] == "Bearer t"
    assert seen[0]["headers"]["Accept-Encoding"] == "identity"
    assert seen[0]["body"] == b'{"model":"mock","messages":[]}'
    assert answer.closed


async def test_a_reply_cut_off_part_way_says_so(jp_fetch, gee_home, monkeypatch):
    class Breaks(Answer):
        def read1(self, most=-1):
            if not self.pieces:
                raise OSError("connection reset")
            return self.pieces.pop(0)

    play_service(monkeypatch, lambda: Breaks(200, pieces=[b'data: {"type":"text","text":"hi"}\n\n']))
    gee.write_token("t")
    response = await jp_fetch("koolgee", "gee", "chat", method="POST", body="{}")
    assert b'"type":"text"' in response.body
    assert b'"code":"offline"' in response.body


async def test_chat_passes_a_refusal_on_and_forgets_a_dead_sign_in(jp_fetch, gee_home, monkeypatch):
    from tornado.httpclient import HTTPClientError

    limit = {"error": {"code": "limit_reached", "message": "You have used this week's Ask Gee allowance."}}
    play_service(monkeypatch, lambda: Answer(402, json.dumps(limit).encode()))
    gee.write_token("t")
    with pytest.raises(HTTPClientError) as error:
        await jp_fetch("koolgee", "gee", "chat", method="POST", body="{}")
    assert error.value.code == 402
    assert json.loads(error.value.response.body) == limit
    assert gee.read_token() == "t"

    play_service(monkeypatch, lambda: Answer(401, b'{"error": {"code": "signed_out", "message": "x"}}'))
    with pytest.raises(HTTPClientError) as error:
        await jp_fetch("koolgee", "gee", "chat", method="POST", body="{}")
    assert error.value.code == 401
    assert gee.read_token() == ""


async def test_chat_when_the_service_cannot_be_reached(jp_fetch, gee_home, monkeypatch):
    from tornado.httpclient import HTTPClientError

    play_service(monkeypatch, down)
    gee.write_token("t")
    with pytest.raises(HTTPClientError) as error:
        await jp_fetch("koolgee", "gee", "chat", method="POST", body="{}")
    assert error.value.code == 503
    assert json.loads(error.value.response.body)["error"]["code"] == "offline"


def test_requests_go_through_the_computers_proxy(monkeypatch):
    import urllib.request

    opened = {}

    class Opener:
        def open(self, request, data=None, timeout=None):
            opened["url"] = request.full_url
            opened["via"] = urllib.request.getproxies()
            raise OSError("stop here")

    # urlopen builds its opener from the proxy settings in force; koolGee must use urlopen.
    monkeypatch.setenv("HTTPS_PROXY", "http://proxy.example.test:3128")
    monkeypatch.setattr(urllib.request, "_opener", Opener())
    with pytest.raises(OSError):
        gee.open_url("GET", "https://gee.example.test/v1/me", {}, None, 5)
    assert opened["url"] == "https://gee.example.test/v1/me"
    assert opened["via"].get("https") == "http://proxy.example.test:3128"


async def test_sign_in_remembers_whose_it_is(jp_fetch, gee_home, monkeypatch):
    answer = json.dumps({"token": "tok", "user": {"email": "ada@example.test", "name": "Ada"}}).encode()
    play_service(monkeypatch, lambda: Answer(200, answer))
    await jp_fetch("koolgee", "gee", "login", method="POST", body=json.dumps({"email": "a", "password": "b"}))
    assert gee.read_token() == "tok" and gee.read_email() == "ada@example.test"


async def test_status_fills_in_whose_an_older_sign_in_is(jp_fetch, gee_home, monkeypatch):
    gee.write_token("tok")
    assert gee.read_email() == ""
    play_service(monkeypatch, lambda: Answer(200, json.dumps({"user": {"email": "ada@example.test"}}).encode()))
    await jp_fetch("koolgee", "gee", "status")
    assert gee.read_token() == "tok" and gee.read_email() == "ada@example.test"


async def test_signing_out_during_a_status_check_stays_signed_out(jp_fetch, gee_home, monkeypatch):
    gee.write_token("tok")

    async def slow_answer(method, path, body=None, token=""):
        gee.forget_token()  # The learner signs out while the service is answering.
        return 200, {"user": {"email": "ada@example.test"}}

    monkeypatch.setattr(gee, "call", slow_answer)
    await jp_fetch("koolgee", "gee", "status")
    assert gee.read_token() == ""
