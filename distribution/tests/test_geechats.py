"""Past Ask Gee chats: kept on this computer, per account."""
import json
from concurrent.futures import ThreadPoolExecutor

import pytest
from tornado.httpclient import HTTPClientError

from koolgee import gee, geechats

pytest_plugins = ["pytest_jupyter.jupyter_server"]


@pytest.fixture
def jp_server_config():
    return {"ServerApp": {"jpserver_extensions": {"koolgee": True}}}


@pytest.fixture
def gee_home(tmp_path, monkeypatch):
    monkeypatch.setenv("KOOLGEE_HOME", str(tmp_path))
    monkeypatch.setenv("KOOLGEE_GEE_URL", "https://gee.example.test/")
    return tmp_path


def chat(title="Explain loops", notebook="lesson.ipynb", words="hello"):
    return {
        "title": title,
        "notebook": notebook,
        "messages": [{"role": "user", "content": [{"type": "text", "text": words}]}],
        "transcript": [{"kind": "user", "text": words}],
    }


def test_a_chat_is_saved_listed_read_and_deleted(tmp_path):
    folder = tmp_path / "acct"
    assert geechats.list_chats(folder) == []
    saved = geechats.save_chat(folder, "chat-0001", chat())
    assert saved["title"] == "Explain loops" and saved["notebook"] == "lesson.ipynb"
    assert geechats.list_chats(folder) == [saved]
    whole = geechats.read_chat(folder, "chat-0001")
    assert whole["messages"] == chat()["messages"] and whole["transcript"] == chat()["transcript"]
    geechats.delete_chat(folder, "chat-0001")
    assert geechats.list_chats(folder) == []
    assert geechats.read_chat(folder, "chat-0001") is None


def test_saving_again_keeps_the_first_date_and_moves_the_chat_to_the_top(tmp_path, monkeypatch):
    times = iter(["2026-01-01T10:00:00+00:00", "2026-01-01T11:00:00+00:00", "2026-01-01T12:00:00+00:00"])
    monkeypatch.setattr(geechats, "_now", lambda: next(times))
    geechats.save_chat(tmp_path, "chat-0001", chat("First"))
    geechats.save_chat(tmp_path, "chat-0002", chat("Second"))
    again = geechats.save_chat(tmp_path, "chat-0001", chat("First, longer"))
    assert again["created"] == "2026-01-01T10:00:00+00:00" and again["updated"] == "2026-01-01T12:00:00+00:00"
    assert [c["title"] for c in geechats.list_chats(tmp_path)] == ["First, longer", "Second"]


def test_only_so_many_chats_are_kept(tmp_path, monkeypatch):
    monkeypatch.setattr(geechats, "MAX_CHATS", 3)
    stamps = (f"2026-01-01T10:00:{n:02d}+00:00" for n in range(60))
    monkeypatch.setattr(geechats, "_now", lambda: next(stamps))
    for n in range(5):
        geechats.save_chat(tmp_path, f"chat-000{n}", chat(f"Chat {n}"))
    assert [c["title"] for c in geechats.list_chats(tmp_path)] == ["Chat 4", "Chat 3", "Chat 2"]
    assert not (tmp_path / "chat-0000.json").exists() and not (tmp_path / "chat-0001.json").exists()


def test_a_chat_that_is_too_long_or_empty_is_not_saved(tmp_path, monkeypatch):
    with pytest.raises(geechats.BadChat):
        geechats.save_chat(tmp_path, "chat-0001", {"title": "x", "messages": [], "transcript": []})
    with pytest.raises(geechats.BadChat):
        geechats.save_chat(tmp_path, "chat-0001", {"title": "x", "messages": "no", "transcript": [1]})
    monkeypatch.setattr(geechats, "MAX_CHAT_BYTES", 300)
    with pytest.raises(geechats.BadChat):
        geechats.save_chat(tmp_path, "chat-0001", chat(words="x" * 400))
    assert geechats.list_chats(tmp_path) == []


def test_a_lost_or_damaged_list_is_built_again_from_the_chats(tmp_path):
    geechats.save_chat(tmp_path, "chat-0001", chat("One"))
    geechats.save_chat(tmp_path, "chat-0002", chat("Two"))
    (tmp_path / geechats.INDEX_FILE).write_text("not json", encoding="utf-8")
    (tmp_path / "chat-0003.json").write_text("{broken", encoding="utf-8")
    assert sorted(c["title"] for c in geechats.list_chats(tmp_path)) == ["One", "Two"]
    assert isinstance(json.loads((tmp_path / geechats.INDEX_FILE).read_text(encoding="utf-8")), list)


def test_a_chat_missing_from_the_list_is_found_again(tmp_path):
    # Another koolGee window wrote the list without knowing of this chat.
    geechats.save_chat(tmp_path, "chat-0001", chat("One"))
    before = (tmp_path / geechats.INDEX_FILE).read_bytes()
    geechats.save_chat(tmp_path, "chat-0002", chat("Two"))
    (tmp_path / geechats.INDEX_FILE).write_bytes(before)
    assert sorted(c["title"] for c in geechats.list_chats(tmp_path)) == ["One", "Two"]
    # And a listed chat whose file is gone is not listed.
    (tmp_path / "chat-0001.json").unlink()
    assert [c["title"] for c in geechats.list_chats(tmp_path)] == ["Two"]


def test_chats_saved_at_the_same_time_are_all_listed(tmp_path):
    with ThreadPoolExecutor(8) as pool:
        list(pool.map(lambda n: geechats.save_chat(tmp_path, f"chat-{n:04d}", chat(f"Chat {n}")), range(40)))
    index = json.loads((tmp_path / geechats.INDEX_FILE).read_text(encoding="utf-8"))
    assert len(index) == len(geechats.list_chats(tmp_path)) == 40
    assert not list(tmp_path.glob("*.part"))


def test_half_an_emoji_does_not_stop_a_save(tmp_path):
    geechats.save_chat(tmp_path, "chat-0001", chat(title="cut \ud83d", words="caf\u00e9 \ud83d"))
    assert geechats.list_chats(tmp_path)[0]["title"] == "cut ?"
    assert geechats.read_chat(tmp_path, "chat-0001")["transcript"][0]["text"] == "caf\u00e9 ?"


def test_a_delete_that_fails_says_so(tmp_path, monkeypatch):
    geechats.save_chat(tmp_path, "chat-0001", chat())

    def locked(self, missing_ok=False):
        raise PermissionError("in use")

    monkeypatch.setattr(geechats.Path, "unlink", locked)
    with pytest.raises(OSError):
        geechats.delete_chat(tmp_path, "chat-0001")
    assert len(geechats.list_chats(tmp_path)) == 1


def test_titles_are_one_short_line(tmp_path):
    saved = geechats.save_chat(tmp_path, "chat-0001", chat(title="  many\n\nlines " + "x" * 500))
    assert saved["title"].startswith("many lines x") and len(saved["title"]) == geechats.MAX_TITLE
    assert geechats.save_chat(tmp_path, "chat-0002", chat(title=7))["title"] == "Chat"


def test_each_account_has_its_own_folder(tmp_path):
    ada = geechats.account_folder(tmp_path, "https://gee.example.test", "Ada@Example.test ")
    assert ada == geechats.account_folder(tmp_path, "https://gee.example.test", "ada@example.test")
    assert ada != geechats.account_folder(tmp_path, "https://gee.example.test", "bob@example.test")
    assert ada != geechats.account_folder(tmp_path, "https://other.example.test", "ada@example.test")
    assert "ada" not in ada.name and ada.parent == tmp_path / geechats.CHATS_FOLDER


async def test_chats_need_a_sign_in(jp_fetch, gee_home):
    with pytest.raises(HTTPClientError) as refused:
        await jp_fetch("koolgee", "gee", "chats")
    assert refused.value.code == 401
    # A sign-in saved without saying whose it is cannot be matched to chats either.
    gee.write_token("t")
    with pytest.raises(HTTPClientError) as refused:
        await jp_fetch("koolgee", "gee", "chats")
    assert refused.value.code == 401


async def test_the_server_saves_lists_opens_and_deletes_chats(jp_fetch, gee_home):
    gee.write_token("t", "ada@example.test")
    assert gee.read_token() == "t" and gee.read_email() == "ada@example.test"
    saved = json.loads((await jp_fetch("koolgee", "gee", "chats", "chat-0001", method="PUT", body=json.dumps(chat()))).body)
    assert saved["id"] == "chat-0001"
    listed = json.loads((await jp_fetch("koolgee", "gee", "chats")).body)
    assert listed == {"chats": [saved]}
    whole = json.loads((await jp_fetch("koolgee", "gee", "chats", "chat-0001")).body)
    assert whole["transcript"] == chat()["transcript"]
    # Another account on the same computer sees none of it.
    gee.write_token("t2", "bob@example.test")
    assert json.loads((await jp_fetch("koolgee", "gee", "chats")).body) == {"chats": []}
    with pytest.raises(HTTPClientError) as missing:
        await jp_fetch("koolgee", "gee", "chats", "chat-0001")
    assert missing.value.code == 404
    gee.write_token("t", "ada@example.test")
    after = json.loads((await jp_fetch("koolgee", "gee", "chats", "chat-0001", method="DELETE")).body)
    assert after == {"chats": []}


async def test_the_server_refuses_what_it_cannot_keep(jp_fetch, gee_home, monkeypatch):
    gee.write_token("t", "ada@example.test")
    with pytest.raises(HTTPClientError) as bad:
        await jp_fetch("koolgee", "gee", "chats", "chat-0001", method="PUT", body="{}")
    assert bad.value.code == 400
    monkeypatch.setattr(geechats, "MAX_CHAT_BYTES", 100)
    with pytest.raises(HTTPClientError) as big:
        await jp_fetch("koolgee", "gee", "chats", "chat-0001", method="PUT", body=json.dumps(chat(words="x" * 500)))
    assert big.value.code == 413
    # Just under the limit as sent, just over it once the dates are added: still "too long".
    body = json.dumps(chat(), separators=(",", ":"))
    monkeypatch.setattr(geechats, "MAX_CHAT_BYTES", len(body) + 5)
    with pytest.raises(HTTPClientError) as near:
        await jp_fetch("koolgee", "gee", "chats", "chat-0001", method="PUT", body=body)
    assert near.value.code == 413
    # An id that could name a file outside the folder never reaches the handler.
    with pytest.raises(HTTPClientError) as odd:
        await jp_fetch("koolgee", "gee", "chats", "..%2F..%2Fx", method="PUT", body=json.dumps(chat()))
    assert odd.value.code == 404


async def test_a_chat_is_not_saved_for_someone_else(jp_fetch, gee_home):
    gee.write_token("t2", "bob@example.test")
    body = json.dumps({**chat(), "account": "ada@example.test"})
    with pytest.raises(HTTPClientError) as other:
        await jp_fetch("koolgee", "gee", "chats", "chat-0001", method="PUT", body=body)
    assert other.value.code == 409
    assert json.loads((await jp_fetch("koolgee", "gee", "chats")).body) == {"chats": []}
