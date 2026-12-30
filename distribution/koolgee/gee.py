"""Ask Gee, on the learner's computer: the bridge between the app and the Gee service.

The page never talks to the Gee service itself and never sees the sign-in token.
It asks this server, which keeps the token in the learner's home folder and
passes requests on:

    GET  <base_url>/koolgee/gee/status            signed in? plan, allowance, models
    POST <base_url>/koolgee/gee/signup | login    {email, password, ...}
    POST <base_url>/koolgee/gee/logout
    POST <base_url>/koolgee/gee/chat              the reply, streamed as it is written
    GET  <base_url>/koolgee/gee/chats             past chats, kept on this computer (geechats.py)

Where the service lives: the `KOOLGEE_GEE_URL` environment variable, else
`DEFAULT_SERVICE_URL` below. With neither, Ask Gee says it is not set up.
"""
from __future__ import annotations

import asyncio
import json
import os
import urllib.error
import urllib.request
from pathlib import Path

from jupyter_server.base.handlers import APIHandler
from jupyter_server.utils import url_path_join
from tornado import web

from . import geechats

# The public Gee service, once there is one (for example "https://gee.koolgee.com").
DEFAULT_SERVICE_URL = ""

ACCOUNT_FILE = "gee-account.json"


def service_url() -> str:
    return (os.environ.get("KOOLGEE_GEE_URL") or DEFAULT_SERVICE_URL).strip().rstrip("/")


def home() -> Path:
    return Path(os.environ.get("KOOLGEE_HOME") or Path.home() / ".koolgee")


def read_token() -> str:
    """The saved sign-in for the service in use, or "" when there is none."""
    try:
        saved = json.loads((home() / ACCOUNT_FILE).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return ""
    if not isinstance(saved, dict) or saved.get("service") != service_url():
        return ""
    token = saved.get("token")
    return token if isinstance(token, str) else ""


def read_email() -> str:
    """Whose sign-in is saved, or "" when that is not known."""
    try:
        saved = json.loads((home() / ACCOUNT_FILE).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return ""
    if not isinstance(saved, dict) or saved.get("service") != service_url() or not saved.get("token"):
        return ""
    email = saved.get("email")
    return email if isinstance(email, str) else ""


def email_of(account: dict) -> str:
    user = account.get("user")
    email = user.get("email") if isinstance(user, dict) else None
    return email if isinstance(email, str) else ""


def write_token(token: str, email: str = "") -> None:
    folder = home()
    folder.mkdir(parents=True, exist_ok=True)
    file = folder / ACCOUNT_FILE
    # Readable by this user only, from the moment it exists.
    handle = os.open(file, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(handle, "w", encoding="utf-8") as out:
        try:
            # A file left by an older version may be open to others.
            os.chmod(file, 0o600)
        except OSError:
            pass
        saved = {"service": service_url(), "token": token}
        if email:
            # Past chats are kept per account (geechats.py).
            saved["email"] = email
        out.write(json.dumps(saved))


def forget_token() -> None:
    try:
        (home() / ACCOUNT_FILE).unlink()
    except OSError:
        pass


OFFLINE = {"code": "offline", "message": "Could not reach Ask Gee. Check your internet connection."}


SERVICE_ERROR = {"code": "service_error", "message": "Ask Gee had a problem. Try again in a moment."}


def open_url(method: str, url: str, headers: dict, body: bytes | None, timeout: float):
    """Open one request to the Gee service and return its response, whatever the status. Blocks.

    urllib, like koolGee's update check: it goes through the computer's web proxy
    (HTTPS_PROXY, the system proxy setting) and trusts the certificates the system
    trusts, so Ask Gee works on school and company networks too.
    """
    request = urllib.request.Request(url, data=body, method=method, headers=headers)
    try:
        return urllib.request.urlopen(request, timeout=timeout)  # noqa: S310 - the owner's own service
    except urllib.error.HTTPError as refused:
        # A refusal (401, 402, ...) is an answer too; it reads like any response.
        return refused


def in_thread(function, *args):
    return asyncio.get_running_loop().run_in_executor(None, function, *args)


# The most of a JSON answer that is read.
MAX_ANSWER = 1_000_000


async def call(method: str, path: str, body: dict | None = None, token: str = "") -> tuple[int, dict]:
    """One JSON request to the service: (status, body). Status 0 means it could not be reached."""
    headers = {"Content-Type": "application/json"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    sent = json.dumps(body or {}).encode() if method == "POST" else None

    def fetch() -> tuple[int, bytes]:
        with open_url(method, service_url() + path, headers, sent, 30) as response:
            return response.status, response.read(MAX_ANSWER)

    try:
        status, answer = await in_thread(fetch)
    except Exception:  # noqa: BLE001 - DNS, refused connection, timeout, proxy trouble: all "offline"
        return 0, {"error": OFFLINE}
    try:
        data = json.loads(answer or b"{}")
    except ValueError:
        data = {}
    if not isinstance(data, dict):
        data = {}
    if status >= 400 and "error" not in data:
        data = {"error": SERVICE_ERROR}
    return status, data


class GeeHandler(APIHandler):
    def reply(self, status: int, data: dict) -> None:
        self.set_status(status)
        self.finish(json.dumps(data))

    def body(self) -> dict:
        try:
            data = json.loads(self.request.body or b"{}")
        except ValueError:
            data = None
        return data if isinstance(data, dict) else {}


class StatusHandler(GeeHandler):
    @web.authenticated
    async def get(self):
        if not service_url():
            return self.reply(200, {"configured": False, "signedIn": False})
        token = read_token()
        if not token:
            return self.reply(200, {"configured": True, "signedIn": False})
        status, data = await call("GET", "/v1/me", token=token)
        if status == 200:
            email = email_of(data)
            if email and read_token() == token and email != read_email():
                # A sign-in saved by an older version did not say whose it was. (Signing out
                # while the service was answering must not bring the sign-in back.)
                write_token(token, email)
            return self.reply(200, {"configured": True, "signedIn": True, **data})
        if status == 401:
            forget_token()
            return self.reply(200, {"configured": True, "signedIn": False})
        # Still signed in as far as we know; the service just did not answer.
        self.reply(200, {"configured": True, "signedIn": True, "offline": True, **data})


class SignInHandler(GeeHandler):
    """Sign up and sign in: the service's answer, minus the token, which stays here."""

    path = ""

    @web.authenticated
    async def post(self):
        if not service_url():
            return self.reply(503, {"error": {"code": "not_configured", "message": "Ask Gee is not set up."}})
        status, data = await call("POST", self.path, self.body())
        if status == 200 and isinstance(data.get("token"), str):
            write_token(data.pop("token"), email_of(data))
            return self.reply(200, {"configured": True, "signedIn": True, **data})
        self.reply(status or 503, data)


class SignupHandler(SignInHandler):
    path = "/v1/signup"


class LoginHandler(SignInHandler):
    path = "/v1/login"


class LogoutHandler(GeeHandler):
    @web.authenticated
    async def post(self):
        token = read_token()
        if token and service_url():
            await call("POST", "/v1/logout", token=token)
        forget_token()
        self.reply(200, {"configured": bool(service_url()), "signedIn": False})


class ChatHandler(GeeHandler):
    closed = False

    def on_connection_close(self):
        self.closed = True

    @web.authenticated
    async def post(self):
        token = read_token()
        if not service_url() or not token:
            return self.reply(401, {"error": {"code": "signed_out", "message": "Please sign in to Ask Gee."}})

        headers = {
            "Content-Type": "application/json",
            "Authorization": f"Bearer {token}",
            # The reply is passed on byte for byte, so it must not arrive compressed.
            "Accept-Encoding": "identity",
        }
        started = False
        status, refused = 0, b""
        response = None
        try:
            # The service sends a line every few seconds even while the AI is quiet,
            # so two minutes with nothing means the connection is gone.
            response = await in_thread(open_url, "POST", service_url() + "/v1/chat", headers, self.request.body, 120)
            status = response.status
            if status != 200:
                refused = await in_thread(response.read, MAX_ANSWER)
            else:
                self.set_header("Content-Type", "text/event-stream")
                self.set_header("Cache-Control", "no-cache")
                while True:
                    # read1: what has arrived so far, without waiting for a full block.
                    chunk = await in_thread(response.read1, 16_384)
                    if not chunk:
                        break
                    if self.closed:
                        # Leaving ends the request to the service, so it stops writing (and charging).
                        return
                    started = True
                    self.write(chunk)
                    await self.flush()
        except Exception:  # noqa: BLE001 - the service, the network, or the page going away
            if self.closed:
                return
            if started:
                # Cut off part-way: say so in the stream's own words.
                self.write(b'data: {"type":"error","code":"offline","message":"The connection to Ask Gee was lost."}\n\n')
                return self.finish(set_content_type="text/event-stream")
            self.clear_header("Cache-Control")
            return self.reply(503, {"error": OFFLINE})
        finally:
            if response is not None:
                try:
                    response.close()
                except Exception:  # noqa: BLE001
                    pass
        if self.closed:
            return
        if started:
            return self.finish(set_content_type="text/event-stream")
        if status == 200:
            # A reply with nothing in it.
            self.clear_header("Cache-Control")
            return self.reply(502, {"error": SERVICE_ERROR})
        if status == 401:
            forget_token()
        try:
            data = json.loads(refused or b"{}")
        except ValueError:
            data = {}
        if not isinstance(data, dict) or "error" not in data:
            data = {"error": SERVICE_ERROR}
        self.reply(status, data)


class ChatsHandler(GeeHandler):
    """Past chats of the signed-in account, kept on this computer."""

    def folder(self):
        email = read_email()
        if not service_url() or not email:
            self.reply(401, {"error": {"code": "signed_out", "message": "Please sign in to Ask Gee."}})
            return None
        return geechats.account_folder(home(), service_url(), email)

    @web.authenticated
    async def get(self, chat_id: str = ""):
        folder = self.folder()
        if folder is None:
            return
        if not chat_id:
            return self.reply(200, {"chats": await in_thread(geechats.list_chats, folder)})
        chat = await in_thread(geechats.read_chat, folder, chat_id)
        if chat is None:
            return self.reply(404, {"error": {"code": "not_found", "message": "That chat is no longer saved."}})
        self.reply(200, chat)

    @web.authenticated
    async def put(self, chat_id: str = ""):
        folder = self.folder()
        if folder is None:
            return
        if not chat_id:
            return self.reply(405, {"error": {"code": "bad_request", "message": "Name the chat to save."}})
        too_long = {"error": {"code": "too_large", "message": "This chat is too long to save."}}
        if len(self.request.body) > geechats.MAX_CHAT_BYTES:
            return self.reply(413, too_long)
        sent = self.body()
        account = sent.get("account")
        if isinstance(account, str) and account and account != read_email():
            # Someone else signed in since the question was asked: not theirs to keep.
            return self.reply(409, {"error": {"code": "other_account", "message": "This chat belongs to another account."}})
        try:
            saved = await in_thread(geechats.save_chat, folder, chat_id, sent)
        except geechats.ChatTooLong:
            return self.reply(413, too_long)
        except geechats.BadChat as problem:
            return self.reply(400, {"error": {"code": "bad_request", "message": str(problem)}})
        except OSError:
            return self.reply(500, {"error": {"code": "not_saved", "message": "This chat could not be saved."}})
        self.reply(200, saved)

    @web.authenticated
    async def delete(self, chat_id: str = ""):
        folder = self.folder()
        if folder is None:
            return
        if chat_id:
            try:
                await in_thread(geechats.delete_chat, folder, chat_id)
            except OSError:
                return self.reply(500, {"error": {"code": "not_saved", "message": "This chat could not be deleted."}})
        self.reply(200, {"chats": await in_thread(geechats.list_chats, folder)})


def gee_routes(base_url: str) -> list:
    def route(name: str) -> str:
        return url_path_join(base_url, "koolgee", "gee", name)

    return [
        (route("status"), StatusHandler),
        (route("signup"), SignupHandler),
        (route("login"), LoginHandler),
        (route("logout"), LogoutHandler),
        (route("chat"), ChatHandler),
        (route("chats"), ChatsHandler),
        (route("chats") + r"/([A-Za-z0-9_-]{8,64})", ChatsHandler),
    ]
