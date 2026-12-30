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


class BadChat(ValueError):
    """What was sent is not a chat that can be saved."""


def account_folder(home: Path, service: str, email: str) -> Path:
    """Where one account's chats are kept. The name gives away neither the service nor the email."""
    name = hashlib.sha256(f"{service}\n{email.strip().lower()}".encode()).hexdigest()[:24]
    return home / CHATS_FOLDER / name


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _write(file: Path, data) -> None:
    """Write JSON so that a crash part-way leaves the old file, readable by this user only."""
    file.parent.mkdir(parents=True, exist_ok=True)
    part = file.with_name(file.name + ".part")
    handle = os.open(part, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(handle, "w", encoding="utf-8") as out:
        out.write(json.dumps(data, ensure_ascii=False))
    os.replace(part, file)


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
        and bool(CHAT_ID.match(entry["id"]))
        and all(isinstance(entry.get(key), str) for key in ("title", "notebook", "created", "updated"))
    )


def list_chats(folder: Path) -> list[dict]:
    """Every saved chat's summary, newest first."""
    index = _read(folder / INDEX_FILE)
    if not isinstance(index, list) or not all(_is_summary(entry) for entry in index):
        index = _rebuild(folder)
    return sorted((_summary(entry) for entry in index), key=lambda entry: entry["updated"], reverse=True)


def _rebuild(folder: Path) -> list[dict]:
    """The list, read from the chats themselves: for a lost or damaged index."""
    found = []
    try:
        files = sorted(folder.glob("*.json"))
    except OSError:
        return []
    for file in files:
        if file.name == INDEX_FILE:
            continue
        chat = _read(file)
        if _is_summary(chat) and chat["id"] == file.stem:
            found.append(_summary(chat))
    if found:
        _write(folder / INDEX_FILE, found)
    return found


def read_chat(folder: Path, chat_id: str) -> dict | None:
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
    if len(json.dumps(chat, ensure_ascii=False).encode()) > MAX_CHAT_BYTES:
        raise BadChat("This chat is too long to save.")
    _write(folder / f"{chat_id}.json", chat)
    index = [entry for entry in list_chats(folder) if entry["id"] != chat_id]
    index.insert(0, _summary(chat))
    for old in index[MAX_CHATS:]:
        _remove(folder / f"{old['id']}.json")
    _write(folder / INDEX_FILE, index[:MAX_CHATS])
    return _summary(chat)


def _remove(file: Path) -> None:
    try:
        file.unlink()
    except OSError:
        pass


def delete_chat(folder: Path, chat_id: str) -> None:
    _remove(folder / f"{chat_id}.json")
    index = [entry for entry in list_chats(folder) if entry["id"] != chat_id]
    _write(folder / INDEX_FILE, index)
