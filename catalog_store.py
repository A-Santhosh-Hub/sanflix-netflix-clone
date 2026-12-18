"""Versioned SQLite store for library configuration and catalog organization.

The legacy JSON catalog remains readable and writable for compatibility. This
store adds external library records and user-managed metadata without coupling
playback progress or preferences to portable media metadata.
"""

import hashlib
import json
import os
from pathlib import Path
import sqlite3
import time
import uuid
from contextlib import contextmanager

SCHEMA_VERSION = 1
CONTENT_TYPES = {"mixed", "movies", "series", "videos", "music", "hub"}
DEFAULT_CATEGORIES = ("Genre", "Mood", "Theme", "Collection", "Audience", "Custom")


@contextmanager
def _connect(path):
    Path(path).parent.mkdir(parents=True, exist_ok=True)
    connection = sqlite3.connect(str(path), timeout=15)
    connection.row_factory = sqlite3.Row
    connection.execute("PRAGMA foreign_keys=ON")
    try:
        yield connection
        connection.commit()
    except Exception:
        connection.rollback()
        raise
    finally:
        connection.close()


def initialize(path, managed_root=None):
    """Create or migrate the catalog schema without changing existing media."""
    with _connect(path) as connection:
        version = connection.execute("PRAGMA user_version").fetchone()[0]
        if version > SCHEMA_VERSION:
            raise RuntimeError("The SANFLIX catalog was created by a newer version.")
        if version == 0:
            connection.executescript("""
                CREATE TABLE libraries (
                    id TEXT PRIMARY KEY,
                    name TEXT NOT NULL,
                    root TEXT NOT NULL,
                    content_type TEXT NOT NULL,
                    enabled INTEGER NOT NULL DEFAULT 1,
                    writable INTEGER NOT NULL DEFAULT 0,
                    allow_symlinks INTEGER NOT NULL DEFAULT 0,
                    managed INTEGER NOT NULL DEFAULT 0,
                    created_at REAL NOT NULL,
                    last_scan_at REAL,
                    last_scan_count INTEGER NOT NULL DEFAULT 0,
                    last_scan_error TEXT,
                    UNIQUE(name)
                );
                CREATE TABLE catalog_items (
                    id TEXT PRIMARY KEY,
                    library_id TEXT NOT NULL REFERENCES libraries(id) ON DELETE CASCADE,
                    relative_path TEXT NOT NULL,
                    item_json TEXT NOT NULL,
                    present INTEGER NOT NULL DEFAULT 1,
                    size_bytes INTEGER,
                    mtime_ns INTEGER,
                    first_seen REAL NOT NULL,
                    last_seen REAL NOT NULL,
                    UNIQUE(library_id, relative_path)
                );
                CREATE INDEX catalog_items_library_present ON catalog_items(library_id, present);
                CREATE TABLE metadata_overrides (
                    item_id TEXT PRIMARY KEY,
                    display_title TEXT,
                    metadata_json TEXT NOT NULL DEFAULT '{}',
                    updated_at REAL NOT NULL
                );
                CREATE TABLE tags (
                    id TEXT PRIMARY KEY,
                    name TEXT NOT NULL,
                    category TEXT NOT NULL,
                    color TEXT NOT NULL DEFAULT '#8b7cff',
                    description TEXT NOT NULL DEFAULT '',
                    created_at REAL NOT NULL
                );
                CREATE UNIQUE INDEX tags_name_category ON tags(lower(name), lower(category));
                CREATE TABLE tag_categories (name TEXT PRIMARY KEY COLLATE NOCASE);
                CREATE TABLE item_tags (
                    item_id TEXT NOT NULL,
                    tag_id TEXT NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
                    PRIMARY KEY(item_id, tag_id)
                );
                CREATE INDEX item_tags_item ON item_tags(item_id);
                CREATE TABLE channels (
                    id TEXT PRIMARY KEY,
                    name TEXT NOT NULL UNIQUE COLLATE NOCASE,
                    description TEXT NOT NULL DEFAULT '',
                    artwork TEXT,
                    visible INTEGER NOT NULL DEFAULT 1,
                    created_at REAL NOT NULL
                );
                CREATE TABLE channel_items (
                    channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
                    item_id TEXT NOT NULL,
                    position INTEGER NOT NULL DEFAULT 0,
                    PRIMARY KEY(channel_id, item_id)
                );
                CREATE INDEX channel_items_item ON channel_items(item_id);
                CREATE TABLE scan_runs (
                    id TEXT PRIMARY KEY,
                    library_id TEXT NOT NULL REFERENCES libraries(id) ON DELETE CASCADE,
                    started_at REAL NOT NULL,
                    finished_at REAL,
                    status TEXT NOT NULL,
                    discovered INTEGER NOT NULL DEFAULT 0,
                    indexed INTEGER NOT NULL DEFAULT 0,
                    current_file TEXT,
                    errors_json TEXT NOT NULL DEFAULT '[]'
                );
            """)
            for category in DEFAULT_CATEGORIES:
                connection.execute("INSERT INTO tag_categories(name) VALUES (?)", (category,))
            connection.execute("PRAGMA user_version=1")
        if managed_root:
            root = os.path.realpath(managed_root)
            connection.execute("""INSERT INTO libraries
                (id,name,root,content_type,enabled,writable,managed,created_at)
                VALUES ('managed','Managed media',?,'mixed',1,1,1,?)
                ON CONFLICT(id) DO UPDATE SET root=excluded.root""", (root, time.time()))


def _library_dict(row):
    if row is None:
        return None
    result = dict(row)
    for field in ("enabled", "writable", "allow_symlinks", "managed"):
        result[field] = bool(result[field])
    return result


def get_library(path, library_id):
    initialize(path)
    with _connect(path) as connection:
        return _library_dict(connection.execute("SELECT * FROM libraries WHERE id=?", (library_id,)).fetchone())


def list_libraries(path, include_disabled=True):
    initialize(path)
    with _connect(path) as connection:
        query = "SELECT * FROM libraries"
        if not include_disabled:
            query += " WHERE enabled=1"
        rows = connection.execute(query + " ORDER BY managed DESC, name COLLATE NOCASE").fetchall()
        return [_library_dict(row) for row in rows]


def add_library(path, name, root, content_type="mixed", writable=False, allow_symlinks=False):
    initialize(path)
    name = str(name or "").strip()
    content_type = str(content_type or "mixed").strip().lower()
    root = os.path.realpath(os.path.expanduser(str(root or "")))
    if not name or len(name) > 100:
        raise ValueError("Library name must be between 1 and 100 characters.")
    if content_type not in CONTENT_TYPES:
        raise ValueError("Choose a supported library content type.")
    if not os.path.isabs(root) or not os.path.isdir(root):
        raise ValueError("Library path must be an existing directory on the server.")
    library_id = uuid.uuid4().hex[:16]
    with _connect(path) as connection:
        try:
            connection.execute("""INSERT INTO libraries
                (id,name,root,content_type,enabled,writable,allow_symlinks,created_at)
                VALUES (?,?,?,?,1,?,?,?)""",
                (library_id, name, root, content_type, int(bool(writable)), int(bool(allow_symlinks)), time.time()))
        except sqlite3.IntegrityError as error:
            raise ValueError("A library with this name already exists.") from error
        return _library_dict(connection.execute("SELECT * FROM libraries WHERE id=?", (library_id,)).fetchone())


def update_library(path, library_id, values):
    allowed = {"name", "content_type", "root", "enabled", "writable", "allow_symlinks"}
    updates = {key: value for key, value in values.items() if key in allowed}
    if not updates:
        raise ValueError("No supported library settings were provided.")
    if "name" in updates:
        updates["name"] = str(updates["name"] or "").strip()
        if not updates["name"] or len(updates["name"]) > 100:
            raise ValueError("Library name must be between 1 and 100 characters.")
    if "content_type" in updates:
        updates["content_type"] = str(updates["content_type"] or "").lower()
        if updates["content_type"] not in CONTENT_TYPES:
            raise ValueError("Choose a supported library content type.")
    if "root" in updates:
        root = os.path.realpath(os.path.expanduser(str(updates["root"] or "")))
        if not os.path.isabs(root) or not os.path.isdir(root):
            raise ValueError("Library path must be an existing directory on the server.")
        updates["root"] = root
    for key in ("enabled", "writable", "allow_symlinks"):
        if key in updates:
            updates[key] = int(bool(updates[key]))
    columns = ",".join(key + "=?" for key in updates)
    initialize(path)
    with _connect(path) as connection:
        try:
            result = connection.execute("UPDATE libraries SET " + columns + " WHERE id=?", (*updates.values(), library_id))
        except sqlite3.IntegrityError as error:
            raise ValueError("A library with this name already exists.") from error
        if not result.rowcount:
            return None
        return _library_dict(connection.execute("SELECT * FROM libraries WHERE id=?", (library_id,)).fetchone())


def remove_library(path, library_id):
    initialize(path)
    with _connect(path) as connection:
        row = connection.execute("SELECT managed FROM libraries WHERE id=?", (library_id,)).fetchone()
        if row is None:
            return False
        if row["managed"]:
            raise ValueError("The managed media library cannot be removed.")
        ids = [item[0] for item in connection.execute("SELECT id FROM catalog_items WHERE library_id=?", (library_id,))]
        for item_id in ids:
            connection.execute("DELETE FROM item_tags WHERE item_id=?", (item_id,))
            connection.execute("DELETE FROM channel_items WHERE item_id=?", (item_id,))
            connection.execute("DELETE FROM metadata_overrides WHERE item_id=?", (item_id,))
        connection.execute("DELETE FROM libraries WHERE id=?", (library_id,))
        return True


def create_scan(path, library_id):
    scan_id = uuid.uuid4().hex
    started = time.time()
    with _connect(path) as connection:
        connection.execute("INSERT INTO scan_runs(id,library_id,started_at,status) VALUES (?,?,?,'running')",
                           (scan_id, library_id, started))
    return scan_id


def update_scan_progress(path, scan_id, discovered, indexed, current_file=None):
    with _connect(path) as connection:
        connection.execute("UPDATE scan_runs SET discovered=?,indexed=?,current_file=? WHERE id=? AND status='running'",
                           (int(discovered), int(indexed), str(current_file or "")[:300], scan_id))


def finish_scan(path, library_id, scan_id, entries, errors=None, discovered=None, complete=True):
    errors = list(errors or [])
    now = time.time()
    with _connect(path) as connection:
        library = connection.execute("SELECT id FROM libraries WHERE id=?", (library_id,)).fetchone()
        if library is None:
            return {"indexed": 0, "discovered": 0}
        if complete:
            connection.execute("UPDATE catalog_items SET present=0 WHERE library_id=?", (library_id,))
        count = 0
        for source in entries:
            entry = dict(source)
            relative = str(entry.get("relative_path") or "").replace("\\", "/").strip("/")
            if not relative or ".." in Path(relative).parts:
                errors.append("Skipped an invalid relative media path.")
                continue
            existing = connection.execute("SELECT id,first_seen FROM catalog_items WHERE library_id=? AND relative_path=?",
                                          (library_id, relative)).fetchone()
            item_id = existing["id"] if existing else hashlib.sha256((library_id + "\0" + relative).encode("utf-8")).hexdigest()[:16]
            entry.pop("relative_path", None)
            entry.update(id=item_id, library_id=library_id, relative_path=relative,
                         file="@" + library_id + "/" + relative)
            size_bytes = entry.get("size_bytes")
            try:
                size_bytes = int(size_bytes) if size_bytes is not None else None
            except (TypeError, ValueError):
                size_bytes = None
            mtime_ns = entry.get("mtime_ns")
            try:
                mtime_ns = int(mtime_ns) if mtime_ns is not None else None
            except (TypeError, ValueError):
                mtime_ns = None
            connection.execute("""INSERT INTO catalog_items
                (id,library_id,relative_path,item_json,present,size_bytes,mtime_ns,first_seen,last_seen)
                VALUES (?,?,?,?,1,?,?,?,?)
                ON CONFLICT(library_id,relative_path) DO UPDATE SET
                    item_json=excluded.item_json,present=1,size_bytes=excluded.size_bytes,
                    mtime_ns=excluded.mtime_ns,last_seen=excluded.last_seen""",
                (item_id, library_id, relative, json.dumps(entry, ensure_ascii=False), size_bytes,
                 mtime_ns, existing["first_seen"] if existing else now, now))
            count += 1
        status = "completed_with_errors" if errors else "completed"
        if errors and not complete:
            status = "partial"
        connection.execute("UPDATE scan_runs SET finished_at=?,status=?,discovered=?,indexed=?,errors_json=? WHERE id=?",
                           (now, status, int(discovered if discovered is not None else count), count,
                            json.dumps(errors, ensure_ascii=False), scan_id))
        connection.execute("UPDATE libraries SET last_scan_at=?,last_scan_count=?,last_scan_error=? WHERE id=?",
                           (now, count, json.dumps(errors, ensure_ascii=False) if errors else None, library_id))
    return {"indexed": count, "discovered": int(discovered if discovered is not None else count),
            "errors": errors, "status": status}


def fail_scan(path, library_id, scan_id, error):
    with _connect(path) as connection:
        now = time.time()
        connection.execute("UPDATE scan_runs SET finished_at=?,status='failed',errors_json=? WHERE id=?",
                           (now, json.dumps([str(error)]), scan_id))
        connection.execute("UPDATE libraries SET last_scan_at=?,last_scan_error=? WHERE id=?",
                           (now, json.dumps([str(error)]), library_id))


def scan_history(path, library_id, limit=20):
    initialize(path)
    with _connect(path) as connection:
        rows = connection.execute("SELECT * FROM scan_runs WHERE library_id=? ORDER BY started_at DESC LIMIT ?",
                                  (library_id, max(1, min(int(limit), 100)))).fetchall()
        result = []
        for row in rows:
            item = dict(row)
            item["errors"] = json.loads(item.pop("errors_json") or "[]")
            result.append(item)
        return result


def external_items(path):
    initialize(path)
    with _connect(path) as connection:
        rows = connection.execute("""SELECT i.item_json FROM catalog_items i
            JOIN libraries l ON l.id=i.library_id
            WHERE i.present=1 AND l.enabled=1 AND l.managed=0
            ORDER BY l.name COLLATE NOCASE,i.relative_path COLLATE NOCASE""").fetchall()
        return [json.loads(row[0]) for row in rows]


def apply_overlays(path, items):
    initialize(path)
    ids = [str(item.get("id")) for item in items if item.get("id")]
    if not ids:
        return items
    overlays, tag_rows, channel_rows = {}, [], []
    with _connect(path) as connection:
        for start in range(0, len(ids), 400):
            subset = ids[start:start + 400]
            params = ",".join("?" for _ in subset)
            for row in connection.execute("SELECT * FROM metadata_overrides WHERE item_id IN (" + params + ")", subset):
                overlays[row["item_id"]] = row
            tag_rows.extend(connection.execute("""SELECT it.item_id,t.id,t.name,t.category,t.color,t.description
                FROM item_tags it JOIN tags t ON t.id=it.tag_id WHERE it.item_id IN (""" + params + ") ORDER BY t.name COLLATE NOCASE", subset).fetchall())
            channel_rows.extend(connection.execute("""SELECT ci.item_id,c.id,c.name,c.description,c.artwork,c.visible
                FROM channel_items ci JOIN channels c ON c.id=ci.channel_id WHERE c.visible=1 AND ci.item_id IN (""" + params + ") ORDER BY ci.position,c.name COLLATE NOCASE", subset).fetchall())
    tags, channels = {}, {}
    for row in tag_rows:
        tags.setdefault(row["item_id"], []).append({key: row[key] for key in ("id", "name", "category", "color", "description")})
    for row in channel_rows:
        channels.setdefault(row["item_id"], []).append({key: row[key] for key in ("id", "name", "description", "artwork", "visible")})
    result = []
    for source in items:
        item = dict(source)
        item_id = str(item.get("id", ""))
        overlay = overlays.get(item_id)
        item.setdefault("library_id", "managed")
        item.setdefault("relative_path", item.get("file", "").removeprefix("media/") if isinstance(item.get("file"), str) else "")
        base_title = item.get("title") or item.get("filename") or "Untitled"
        if overlay and overlay["display_title"]:
            item["display_title"] = overlay["display_title"]
            item["title"] = overlay["display_title"]
        else:
            item.setdefault("display_title", base_title)
        portable = item.get("portable_metadata") or item.get("embedded_metadata") or {}
        item_metadata = dict(portable) if isinstance(portable, dict) else {}
        if overlay:
            try:
                item_metadata.update(json.loads(overlay["metadata_json"] or "{}"))
            except (TypeError, ValueError):
                pass
        item["metadata"] = item_metadata
        item["tags"] = tags.get(item_id, [])
        item["channels"] = channels.get(item_id, [])
        result.append(item)
    return result


def save_metadata(path, item_id, display_title=None, metadata=None):
    initialize(path)
    with _connect(path) as connection:
        current = connection.execute("SELECT display_title,metadata_json FROM metadata_overrides WHERE item_id=?", (item_id,)).fetchone()
        old = json.loads(current["metadata_json"] or "{}") if current else {}
        if metadata:
            old.update(metadata)
        title = display_title if display_title is not None else (current["display_title"] if current else None)
        connection.execute("""INSERT INTO metadata_overrides(item_id,display_title,metadata_json,updated_at)
            VALUES (?,?,?,?) ON CONFLICT(item_id) DO UPDATE SET
            display_title=excluded.display_title,metadata_json=excluded.metadata_json,updated_at=excluded.updated_at""",
            (item_id, title, json.dumps(old, ensure_ascii=False), time.time()))
        return {"display_title": title, "metadata": old}


def get_metadata(path, item_id):
    initialize(path)
    with _connect(path) as connection:
        row = connection.execute("SELECT display_title,metadata_json FROM metadata_overrides WHERE item_id=?", (item_id,)).fetchone()
        return {"display_title": row["display_title"], "metadata": json.loads(row["metadata_json"] or "{}")} if row else {"display_title": None, "metadata": {}}


def list_tag_categories(path):
    initialize(path)
    with _connect(path) as connection:
        return [row[0] for row in connection.execute("SELECT name FROM tag_categories ORDER BY name COLLATE NOCASE")]


def save_tag_category(path, name, previous=None):
    initialize(path)
    name = str(name or "").strip()
    if not name or len(name) > 40:
        raise ValueError("Tag category must be between 1 and 40 characters.")
    with _connect(path) as connection:
        if previous:
            try:
                cursor = connection.execute("UPDATE tag_categories SET name=? WHERE name=? COLLATE NOCASE", (name, previous))
            except sqlite3.IntegrityError as error:
                raise ValueError("That tag category already exists.") from error
            if not cursor.rowcount:
                raise ValueError("Tag category was not found.")
            connection.execute("UPDATE tags SET category=? WHERE category=? COLLATE NOCASE", (name, previous))
        else:
            try:
                connection.execute("INSERT INTO tag_categories(name) VALUES (?)", (name,))
            except sqlite3.IntegrityError as error:
                raise ValueError("That tag category already exists.") from error
    return name


def list_tags(path):
    initialize(path)
    with _connect(path) as connection:
        tags = []
        for row in connection.execute("""SELECT t.*,COUNT(it.item_id) AS item_count FROM tags t
            LEFT JOIN item_tags it ON it.tag_id=t.id GROUP BY t.id ORDER BY t.category COLLATE NOCASE,t.name COLLATE NOCASE"""):
            tags.append(dict(row))
        return tags


def save_tag(path, values, tag_id=None):
    initialize(path)
    name = str(values.get("name") or "").strip()
    category = str(values.get("category") or "Custom").strip()
    color = str(values.get("color") or "#8b7cff").strip()
    description = str(values.get("description") or "").strip()
    if not name or len(name) > 80 or len(description) > 500 or len(category) > 40:
        raise ValueError("Enter a tag name up to 80 characters and a description up to 500 characters.")
    if not (len(color) == 7 and color.startswith("#") and all(c in "0123456789abcdefABCDEF" for c in color[1:])):
        raise ValueError("Tag color must be a six-digit hex color.")
    tag_id = tag_id or uuid.uuid4().hex[:16]
    with _connect(path) as connection:
        if not connection.execute("SELECT 1 FROM tag_categories WHERE name=? COLLATE NOCASE", (category,)).fetchone():
            raise ValueError("Create the tag category before using it.")
        try:
            connection.execute("""INSERT INTO tags(id,name,category,color,description,created_at) VALUES (?,?,?,?,?,?)
                ON CONFLICT(id) DO UPDATE SET name=excluded.name,category=excluded.category,color=excluded.color,description=excluded.description""",
                (tag_id, name, category, color, description, time.time()))
        except sqlite3.IntegrityError as error:
            raise ValueError("A tag with that name already exists in this category.") from error
    return next(tag for tag in list_tags(path) if tag["id"] == tag_id)


def delete_tag(path, tag_id):
    initialize(path)
    with _connect(path) as connection:
        return connection.execute("DELETE FROM tags WHERE id=?", (tag_id,)).rowcount > 0


def assign_tags(path, item_ids, tag_ids, mode="replace"):
    initialize(path)
    item_ids = list(dict.fromkeys(str(value) for value in item_ids if value))
    tag_ids = list(dict.fromkeys(str(value) for value in tag_ids if value))
    if len(item_ids) > 500 or len(tag_ids) > 100:
        raise ValueError("Select up to 500 media items and 100 tags at a time.")
    with _connect(path) as connection:
        known = {row[0] for row in connection.execute("SELECT id FROM tags WHERE id IN (" + ",".join("?" for _ in tag_ids) + ")", tag_ids)} if tag_ids else set()
        if known != set(tag_ids):
            raise ValueError("One or more tags were not found.")
        for item_id in item_ids:
            if mode == "replace":
                connection.execute("DELETE FROM item_tags WHERE item_id=?", (item_id,))
            if mode != "remove":
                for tag_id in tag_ids:
                    connection.execute("INSERT OR IGNORE INTO item_tags(item_id,tag_id) VALUES (?,?)", (item_id, tag_id))
            else:
                for tag_id in tag_ids:
                    connection.execute("DELETE FROM item_tags WHERE item_id=? AND tag_id=?", (item_id, tag_id))
    return True


def list_channels(path, visible_only=False):
    initialize(path)
    with _connect(path) as connection:
        query = "SELECT * FROM channels"
        if visible_only:
            query += " WHERE visible=1"
        result = []
        for row in connection.execute(query + " ORDER BY name COLLATE NOCASE"):
            channel = dict(row)
            channel["visible"] = bool(channel["visible"])
            channel["items"] = [item[0] for item in connection.execute(
                "SELECT item_id FROM channel_items WHERE channel_id=? ORDER BY position,item_id", (channel["id"],))]
            result.append(channel)
        return result


def save_channel(path, values, channel_id=None):
    initialize(path)
    name = str(values.get("name") or "").strip()
    description = str(values.get("description") or "").strip()
    artwork = str(values.get("artwork") or "").strip() or None
    if not name or len(name) > 100 or len(description) > 1000:
        raise ValueError("Enter a channel name up to 100 characters and a description up to 1,000 characters.")
    channel_id = channel_id or uuid.uuid4().hex[:16]
    with _connect(path) as connection:
        try:
            connection.execute("""INSERT INTO channels(id,name,description,artwork,visible,created_at) VALUES (?,?,?,?,?,?)
                ON CONFLICT(id) DO UPDATE SET name=excluded.name,description=excluded.description,artwork=excluded.artwork,visible=excluded.visible""",
                (channel_id, name, description, artwork, int(bool(values.get("visible", True))), time.time()))
        except sqlite3.IntegrityError as error:
            raise ValueError("A channel with that name already exists.") from error
    return next(channel for channel in list_channels(path) if channel["id"] == channel_id)


def delete_channel(path, channel_id):
    initialize(path)
    with _connect(path) as connection:
        return connection.execute("DELETE FROM channels WHERE id=?", (channel_id,)).rowcount > 0


def set_channel_items(path, channel_id, item_ids):
    item_ids = list(dict.fromkeys(str(value) for value in item_ids if value))
    if len(item_ids) > 500:
        raise ValueError("A channel can contain up to 500 items.")
    initialize(path)
    with _connect(path) as connection:
        if not connection.execute("SELECT 1 FROM channels WHERE id=?", (channel_id,)).fetchone():
            return False
        connection.execute("DELETE FROM channel_items WHERE channel_id=?", (channel_id,))
        connection.executemany("INSERT INTO channel_items(channel_id,item_id,position) VALUES (?,?,?)",
                               [(channel_id, item_id, index) for index, item_id in enumerate(item_ids)])
    return True


def rename_catalog_item(path, item_id, library_id, old_relative, new_relative):
    """Keep curation and metadata attached after an authorized physical rename."""
    initialize(path)
    with _connect(path) as connection:
        row = connection.execute("SELECT item_json FROM catalog_items WHERE id=? AND library_id=? AND relative_path=?",
                                 (item_id, library_id, old_relative)).fetchone()
        if not row:
            return False
        entry = json.loads(row["item_json"])
        entry["relative_path"] = new_relative
        entry["file"] = "@" + library_id + "/" + new_relative
        entry["filename"] = Path(new_relative).name
        connection.execute("UPDATE catalog_items SET relative_path=?,item_json=? WHERE id=?",
                           (new_relative, json.dumps(entry, ensure_ascii=False), item_id))
        return True


def rename_catalog_prefix(path, library_id, old_relative, new_relative):
    old_relative = str(old_relative).rstrip("/")
    new_relative = str(new_relative).rstrip("/")
    initialize(path)
    with _connect(path) as connection:
        rows = [row for row in connection.execute("SELECT id,relative_path,item_json FROM catalog_items WHERE library_id=?",
                                                  (library_id,)).fetchall()
                if row["relative_path"] == old_relative or row["relative_path"].startswith(old_relative + "/")]
        updates = []
        for row in rows:
            suffix = row["relative_path"][len(old_relative):]
            next_path = new_relative + suffix
            entry = json.loads(row["item_json"])
            entry["relative_path"] = next_path
            entry["file"] = "@" + library_id + "/" + next_path
            entry["filename"] = Path(next_path).name
            updates.append((next_path, json.dumps(entry, ensure_ascii=False), row["id"]))
        for relative, _, item_id in updates:
            collision = connection.execute("SELECT id FROM catalog_items WHERE library_id=? AND relative_path=? AND id<>?",
                                           (library_id, relative, item_id)).fetchone()
            if collision:
                raise ValueError("The rename would collide with an indexed media path.")
        connection.executemany("UPDATE catalog_items SET relative_path=?,item_json=? WHERE id=?", updates)
        return len(updates)


def replace_item_id(path, old_id, new_id):
    if old_id == new_id:
        return
    initialize(path)
    with _connect(path) as connection:
        row = connection.execute("SELECT display_title,metadata_json FROM metadata_overrides WHERE item_id=?", (old_id,)).fetchone()
        if row:
            connection.execute("INSERT OR REPLACE INTO metadata_overrides(item_id,display_title,metadata_json,updated_at) VALUES (?,?,?,?)",
                               (new_id, row["display_title"], row["metadata_json"], time.time()))
            connection.execute("DELETE FROM metadata_overrides WHERE item_id=?", (old_id,))
        for table, keys in (("item_tags", "item_id,tag_id"), ("channel_items", "channel_id,item_id,position")):
            rows = connection.execute("SELECT * FROM " + table + " WHERE item_id=?", (old_id,)).fetchall()
            for assoc in rows:
                if table == "item_tags":
                    connection.execute("INSERT OR IGNORE INTO item_tags(item_id,tag_id) VALUES (?,?)", (new_id, assoc["tag_id"]))
                else:
                    connection.execute("INSERT OR IGNORE INTO channel_items(channel_id,item_id,position) VALUES (?,?,?)",
                                       (assoc["channel_id"], new_id, assoc["position"]))
            connection.execute("DELETE FROM " + table + " WHERE item_id=?", (old_id,))


def update_catalog_payload(path, item_id, entry):
    initialize(path)
    with _connect(path) as connection:
        connection.execute("UPDATE catalog_items SET item_json=?,size_bytes=?,mtime_ns=?,present=1,last_seen=? WHERE id=?",
                           (json.dumps(entry, ensure_ascii=False), entry.get("size_bytes"), entry.get("mtime_ns"), time.time(), item_id))
