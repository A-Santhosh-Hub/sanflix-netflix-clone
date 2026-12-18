"""External-library and catalog-management tests use temporary media roots."""

import json
import os
import sqlite3
from pathlib import Path
import sys
import tempfile
import unittest
from contextlib import closing
from unittest.mock import patch
from urllib.parse import quote

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import sanflix_test_env  # noqa: F401
import app
import catalog_store
import media_file_service
import media_library_service
import metadata_service
import scan_media
from media_utils import atomic_json


class MediaManagementTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="sanflix-media-management-")
        self.root = Path(self.temporary.name).resolve()
        self.media = self.root / "media"
        self.media.mkdir()
        self.database = self.root / "database"
        self.database.mkdir()
        self.catalog = self.database / "media_library.json"
        atomic_json(self.catalog, [])
        self.thumbnails = self.root / "thumbnails"
        self.thumbnails.mkdir()
        self.hls = self.root / "hls_cache"
        self.hls.mkdir()
        self.stack = []
        for target, name, value in (
            (app, "BASE_DIR", str(self.root)), (app, "MEDIA_DIR", str(self.media)),
            (app, "DATABASE_FILE", str(self.catalog)), (app, "THUMBNAILS_DIR", str(self.thumbnails)),
            (app, "HLS_DIR", str(self.hls)),
        ):
            manager = patch.object(target, name, value)
            manager.start(); self.stack.append(manager)
        for target, name, value in (
            (app, "_library_cache", {"data": None, "mtime": None, "etag": None}),
            (app, "_codec_cache", {}), (app, "_hls_jobs", {}), (app, "_login_failures", {}),
            (app, "_revoked", {"stamp": None, "data": {}}),
        ):
            manager = patch.object(target, name, value)
            manager.start(); self.stack.append(manager)
        config = patch.dict(app.app.config, TESTING=True,
                            ADMIN_PASSWORD_HASH=app.generate_password_hash("management-admin-pass"),
                            VIEW_PASSWORD_HASH=app.generate_password_hash("management-view-pass"))
        config.start(); self.stack.append(config)
        self.client = app.app.test_client()
        self.client.get("/")
        with self.client.session_transaction() as session:
            self.csrf = session["csrf_token"]
        self.headers = {"X-CSRF-Token": self.csrf}
        response = self.client.post("/api/admin/login", json={"password": "management-admin-pass"}, headers=self.headers)
        self.assertEqual(response.status_code, 200)
        self.catalog_db = self.database / "media_catalog.sqlite3"

    def tearDown(self):
        for future in app._hls_jobs.values():
            future.result(timeout=30)
        for manager in reversed(self.stack):
            manager.stop()
        self.temporary.cleanup()

    def add_library(self, name, root, content_type="mixed", writable=False):
        response = self.client.post("/api/admin/libraries", json={
            "name": name, "path": str(root), "content_type": content_type, "writable": writable,
        }, headers=self.headers)
        self.assertEqual(response.status_code, 201, response.get_data(as_text=True))
        return response.json

    def put_catalog_item(self, library, relative, data=b"video-bytes", **metadata):
        full = Path(library["root"]) / relative
        full.parent.mkdir(parents=True, exist_ok=True)
        full.write_bytes(data)
        scan_id = catalog_store.create_scan(self.catalog_db, library["id"])
        result = catalog_store.finish_scan(self.catalog_db, library["id"], scan_id, [
            {"relative_path": relative, "title": Path(relative).stem, "filename": Path(relative).name,
             "category": "movie", "media_type": "video", "size_bytes": len(data), **metadata}
        ], discovered=1)
        self.assertEqual(result["indexed"], 1)
        return catalog_store.external_items(self.catalog_db)[-1]

    def test_recursive_external_scan_multiple_roots_and_preserves_files(self):
        first_root, second_root = self.root / "mount-a", self.root / "mount-b"
        for folder in (first_root, second_root): folder.mkdir()
        first = first_root / "films" / "Example.mkv"
        second = second_root / "Nested" / "Another.mp4"
        first.parent.mkdir(); second.parent.mkdir()
        first.write_bytes(b"unchanged-a"); second.write_bytes(b"unchanged-b")
        first_library = self.add_library("A", first_root, "movies")
        second_library = self.add_library("B", second_root, "videos")

        def fake_probe(path, root, content_type="mixed", **kwargs):
            return {"title": Path(path).stem, "filename": Path(path).name, "category": "video",
                    "media_type": "video", "size_bytes": Path(path).stat().st_size,
                    "relative_path": Path(path).relative_to(root).as_posix()}

        with patch("media_library_service.shutil.which", return_value="/usr/bin/mock"), \
             patch("scan_media.scan_file", side_effect=fake_probe):
            first_result = media_library_service.scan_library(self.catalog_db, first_library["id"])
            second_result = media_library_service.scan_library(self.catalog_db, second_library["id"])
        self.assertEqual((first_result["indexed"], second_result["indexed"]), (1, 1))
        items = catalog_store.external_items(self.catalog_db)
        self.assertEqual(len(items), 2)
        self.assertTrue(all(item["file"].startswith("@") for item in items))
        self.assertNotIn(str(first_root), json.dumps(items))
        self.assertEqual(first.read_bytes(), b"unchanged-a")
        self.assertEqual(second.read_bytes(), b"unchanged-b")

    def test_scan_marks_missing_catalog_entries_unavailable_without_deleting_files(self):
        root = self.root / "mount"
        root.mkdir()
        video = root / "Keep.mp4"
        video.write_bytes(b"source")
        library = self.add_library("Collection", root)
        with patch("media_library_service.shutil.which", return_value="/usr/bin/mock"), \
             patch("scan_media.scan_file", return_value={"title": "Keep", "filename": "Keep.mp4", "size_bytes": 6}):
            media_library_service.scan_library(self.catalog_db, library["id"])
        self.assertEqual(len(catalog_store.external_items(self.catalog_db)), 1)
        video.unlink()
        with patch("media_library_service.shutil.which", return_value="/usr/bin/mock"), \
             patch("scan_media.scan_file"):
            media_library_service.scan_library(self.catalog_db, library["id"])
        self.assertEqual(catalog_store.external_items(self.catalog_db), [])

    def test_symlink_outside_root_is_skipped_and_never_resolved(self):
        root, outside = self.root / "mount", self.root / "outside.mp4"
        root.mkdir(); outside.write_bytes(b"outside")
        (root / "escape.mp4").symlink_to(outside)
        library = {"root": str(root), "allow_symlinks": False}
        with self.assertRaises(ValueError):
            media_file_service.resolve_in_library(library, "escape.mp4")
        result = scan_media.scan_library_files(str(root), allow_symlinks=False)
        self.assertEqual(result["discovered"], 0)
        self.assertEqual(outside.read_bytes(), b"outside")

    def test_virtual_path_rejects_traversal_and_unauthorized_paths(self):
        root = self.root / "mount"; root.mkdir()
        library = self.add_library("Safe", root)
        file = root / "Clip.mp4"; file.write_bytes(b"safe")
        config = catalog_store.get_library(self.catalog_db, library["id"])
        with self.assertRaises(ValueError):
            media_file_service.resolve_in_library(config, "../secret.mp4")
        with self.assertRaises(ValueError):
            media_file_service.resolve_in_library(config, "Clip.mp4/../../secret.mp4")

    def test_read_only_library_allows_display_title_but_blocks_physical_rename(self):
        root = self.root / "read-only"; root.mkdir()
        library = self.add_library("Read only", root, writable=False)
        item = self.put_catalog_item(library, "Film.mp4")
        renamed = self.client.post(f"/api/admin/media/{item['id']}/rename", json={"filename": "Changed.mp4"}, headers=self.headers)
        self.assertEqual(renamed.status_code, 403)
        edit = self.client.patch(f"/api/admin/media/{item['id']}", json={"display_title": "A new display title"}, headers=self.headers)
        self.assertEqual(edit.status_code, 200, edit.get_data(as_text=True))
        self.assertEqual(edit.json["title"], "A new display title")
        self.assertTrue((root / "Film.mp4").exists())

    def test_file_rename_preserves_extension_and_rejects_collisions(self):
        root = self.root / "writable"; root.mkdir()
        (root / "Film.mp4").write_bytes(b"original")
        (root / "Taken.mp4").write_bytes(b"keep")
        library = {"root": str(root), "writable": True, "allow_symlinks": False}
        with self.assertRaises(FileExistsError):
            media_file_service.rename_in_library(library, "Film.mp4", "Taken.mp4")
        with self.assertRaises(ValueError):
            media_file_service.rename_in_library(library, "Film.mp4", "Film.mkv")
        old, new = media_file_service.rename_in_library(library, "Film.mp4", "New Film.mp4")
        self.assertEqual((old, new), ("Film.mp4", "New Film.mp4"))
        self.assertEqual((root / "New Film.mp4").read_bytes(), b"original")
        self.assertEqual((root / "Taken.mp4").read_bytes(), b"keep")

    def test_metadata_conflict_preview_json_and_nfo_export(self):
        root = self.root / "metadata"; root.mkdir()
        media = root / "Film.mkv"; media.write_bytes(b"media")
        Path(str(media) + ".sanflix.json").write_text(json.dumps({"metadata": {"title": "Sidecar", "year": 2020}}))
        item = {"title": "Catalog title", "technical": {"format_tags": {"title": "Embedded"}}}
        preview = metadata_service.preview(item, media, {"title": "Database title", "year": 2021})
        self.assertEqual(preview["resolved"]["title"], "Database title")
        self.assertEqual(preview["resolved"]["year"], 2021)
        self.assertIn("title", {entry["field"] for entry in preview["conflicts"]})
        self.assertEqual(metadata_service.metadata_for_import(
            item, media, "resolved", {"title": "Database title"})["title"], "Database title")
        json_file = Path(metadata_service.export_metadata(media, {"title": "Portable", "genre": ["Drama"]}, "json"))
        self.assertEqual(json.loads(json_file.read_text())["metadata"]["title"], "Portable")
        nfo_file = Path(metadata_service.export_metadata(media, {"title": "Portable", "genre": ["Drama"], "cast": ["Actor"]}, "nfo"))
        self.assertEqual(metadata_service.read_nfo(nfo_file)["cast"], ["Actor"])

    def test_tag_and_channel_crud_associations_and_order(self):
        root = self.root / "items"; root.mkdir()
        library = self.add_library("Items", root)
        first = self.put_catalog_item(library, "One.mp4")
        scan_id = catalog_store.create_scan(self.catalog_db, library["id"])
        catalog_store.finish_scan(self.catalog_db, library["id"], scan_id, [
            {"relative_path": "Two.mp4", "title": "Two", "filename": "Two.mp4", "size_bytes": 1}
        ], discovered=1)
        items = catalog_store.external_items(self.catalog_db)
        second = next(item for item in items if item["filename"] == "Two.mp4")
        tag = catalog_store.save_tag(self.catalog_db, {"name": "Cozy", "category": "Mood", "color": "#ffaa00"})
        with self.assertRaises(ValueError):
            catalog_store.save_tag_category(self.catalog_db, "Mood", "Custom")
        catalog_store.assign_tags(self.catalog_db, [first["id"], second["id"]], [tag["id"]], "add")
        channel = catalog_store.save_channel(self.catalog_db, {"name": "Sunday", "description": "For Sunday"})
        catalog_store.set_channel_items(self.catalog_db, channel["id"], [second["id"], first["id"]])
        self.assertEqual(catalog_store.list_channels(self.catalog_db)[0]["items"], [second["id"], first["id"]])
        tagged = catalog_store.apply_overlays(self.catalog_db, items)
        self.assertTrue(all(len(item["tags"]) == 1 for item in tagged))
        self.assertTrue(catalog_store.delete_tag(self.catalog_db, tag["id"]))
        self.assertTrue(catalog_store.delete_channel(self.catalog_db, channel["id"]))

    def test_database_migration_is_versioned_and_idempotent(self):
        catalog_store.initialize(self.catalog_db, self.media)
        catalog_store.initialize(self.catalog_db, self.media)
        with closing(sqlite3.connect(self.catalog_db)) as connection:
            self.assertEqual(connection.execute("PRAGMA user_version").fetchone()[0], catalog_store.SCHEMA_VERSION)
            names = {row[0] for row in connection.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        self.assertTrue({"libraries", "catalog_items", "tags", "channels", "scan_runs"}.issubset(names))
        self.assertEqual(json.loads(self.catalog.read_text()), [])

    def test_external_stream_uses_catalog_virtual_path(self):
        root = self.root / "stream"; root.mkdir()
        library = self.add_library("Stream", root)
        item = self.put_catalog_item(library, "Watch.mp4", data=b"stream bytes")
        with patch.object(app, "get_file_codecs", return_value={"default_audio_index": None, "audio_tracks": []}), \
             patch.object(app, "get_stream_strategy", return_value="direct"):
            response = self.client.get("/stream/" + quote(item["file"], safe="/@"))
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.data, b"stream bytes")
        self.assertNotIn(str(root), response.headers.get("Content-Disposition", ""))
        response.close()


if __name__ == "__main__":
    unittest.main()
