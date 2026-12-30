"""Past Ask Gee chats, kept on the learner's own computer.

A chat is saved when a reply ends and can be opened again later from the
"Past chats" list in the panel. Nothing here goes to the Gee service: the
files live in the learner's koolGee folder, one folder per account, so two
people who share a computer account do not see each other's chats.

    <home>/gee-chats/<account>/index.json     the list: id, title, notebook, dates
    <home>/gee-chats/<account>/<id>.json      one chat in full

    GET    <base_url>/koolgee/gee/chats         the list, newest first
    GET    <base_url>/koolgee/gee/chats/<id>    one chat
    PUT    <base_url>/koolgee/gee/chats/<id>    save one chat
    DELETE <base_url>/koolgee/gee/chats/<id>    delete one chat
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import threading
from datetime import datetime, timezone
from pathlib import Path

CHATS_FOLDER = "gee-chats"
INDEX_FILE = "index.json"
# The most one saved chat may be, as JSON. A chat past this is not saved.
MAX_CHAT_BYTES = 2_000_000
# The most chats kept for one account; the ones not touched for longest go first.
MAX_CHATS = 100
MAX_TITLE = 120
MAX_NOTEBOOK = 300

CHAT_ID = re.compile(r"^[A-Za-z0-9_-]{8,64}$")


# Requests run in threads, and each change reads the list before it writes it.
_lock = threading.RLock()


class BadChat(ValueError):
    """What was sent is not a chat that can be saved."""


class ChatTooLong(BadChat):
    """The chat is past MAX_CHAT_BYTES."""


def account_folder(home: Path, service: str, email: str) -> Path:
    """Where one account's chats are kept. The name gives away neither the service nor the email."""
    name = hashlib.sha256(f"{service}\n{email.strip().lower()}".encode()).hexdigest()[:24]
    return home / CHATS_FOLDER / name


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _json(data) -> bytes:
    # "replace": half of an emoji (text cut in the middle of one) cannot be written as UTF-8.
    return json.dumps(data, ensure_ascii=False, separators=(",", ":")).encode("utf-8", "replace")


def _write(file: Path, data: bytes) -> None:
    """Write a file so that a crash part-way leaves the old one, readable by this user only."""
    file.parent.mkdir(parents=True, exist_ok=True)
    # Named per process: several koolGee windows may save to the same folder.
    part = file.with_name(f"{file.name}.{os.getpid()}.part")
    try:
        handle = os.open(part, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(handle, "wb") as out:
            out.write(data)
        os.replace(part, file)
    except OSError:
        part.unlink(missing_ok=True)
        raise


def _write_index(folder: Path, index: list[dict]) -> None:
    """Save the list. It can always be built again from the chats, so failing here loses nothing."""
    try:
        _write(folder / INDEX_FILE, _json(index))
    except OSError:
        pass


def _read(file: Path):
    try:
        return json.loads(file.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None


def _summary(chat: dict) -> dict:
    return {key: chat[key] for key in ("id", "title", "notebook", "created", "updated")}


def _is_summary(entry) -> bool:
    return (
        isinstance(entry, dict)
        and isinstance(entry.get("id"), str)
        and bool(CHAT_ID.fullmatch(entry["id"]))
        and all(isinstance(entry.get(key), str) for key in ("title", "notebook", "created", "updated"))
    )


def list_chats(folder: Path) -> list[dict]:
    """Every saved chat's summary, newest first.

    The index saves reading every chat, but the chat files decide: another koolGee
    window may have written the index without a chat this one saved.
    """
    with _lock:
        index = _read(folder / INDEX_FILE)
        listed = {entry["id"]: _summary(entry) for entry in index if _is_summary(entry)} if isinstance(index, list) else {}
        try:
            files = {file.stem: file for file in sorted(folder.glob("*.json")) if file.name != INDEX_FILE}
        except OSError:
            files = {}
        found = [entry for chat_id, entry in listed.items() if chat_id in files]
        for chat_id, file in files.items():
            if chat_id not in listed:
                chat = _read(file)
                if _is_summary(chat) and chat["id"] == chat_id:
                    found.append(_summary(chat))
        if found != index and (found or index):
            _write_index(folder, found)
        return sorted(found, key=lambda entry: entry["updated"], reverse=True)


def read_chat(folder: Path, chat_id: str) -> dict | None:
    with _lock:
        chat = _read(folder / f"{chat_id}.json")
    if not _is_summary(chat) or chat["id"] != chat_id:
        return None
    if not isinstance(chat.get("messages"), list) or not isinstance(chat.get("transcript"), list):
        return None
    return chat


def _text(value, limit: int) -> str:
    return " ".join(value.split())[:limit] if isinstance(value, str) else ""


def save_chat(folder: Path, chat_id: str, sent: dict) -> dict:
    """Save one chat and return its summary. Raises BadChat when it cannot be kept."""
    messages, transcript = sent.get("messages"), sent.get("transcript")
    if not isinstance(messages, list) or not isinstance(transcript, list) or not transcript:
        raise BadChat("A chat needs its messages and what was shown.")
    with _lock:
        return _save(folder, chat_id, sent, messages, transcript)


def _save(folder: Path, chat_id: str, sent: dict, messages: list, transcript: list) -> dict:
    now = _now()
    before = _read(folder / f"{chat_id}.json")
    created = before["created"] if _is_summary(before) else now
    chat = {
        "id": chat_id,
        "title": _text(sent.get("title"), MAX_TITLE) or "Chat",
        "notebook": _text(sent.get("notebook"), MAX_NOTEBOOK),
        "created": created,
        "updated": now,
        "messages": messages,
        "transcript": transcript,
    }
    data = _json(chat)
    if len(data) > MAX_CHAT_BYTES:
        raise ChatTooLong("This chat is too long to save.")
    _write(folder / f"{chat_id}.json", data)
    index = [entry for entry in list_chats(folder) if entry["id"] != chat_id]
    index.insert(0, _summary(chat))
    for old in index[MAX_CHATS:]:
        try:
            (folder / f"{old['id']}.json").unlink(missing_ok=True)
        except OSError:
            pass  # In use just now; the next save tries again.
    _write_index(folder, index[:MAX_CHATS])
    return _summary(chat)


def delete_chat(folder: Path, chat_id: str) -> None:
    """Delete one chat. Raises OSError when its file could not be removed."""
    with _lock:
        (folder / f"{chat_id}.json").unlink(missing_ok=True)
        list_chats(folder)  # Takes the chat off the saved list too.
