"""External library configuration and recursive, read-only catalog scanning."""

import os
import shutil
import threading
import time

import catalog_store
import scan_media
from metadata_service import read_sidecar


def database_path(base_dir):
    return os.environ.get("SANFLIX_CATALOG_DB") or os.path.join(base_dir, "database", "media_catalog.sqlite3")


def initialize(base_dir, media_dir):
    path = database_path(base_dir)
    catalog_store.initialize(path, media_dir)
    return path


def scan_library(path, library_id, logger=None):
    library = catalog_store.get_library(path, library_id)
    if not library:
        raise ValueError("Media library was not found.")
    if not library["enabled"]:
        raise ValueError("Enable this library before scanning it.")
    scan_id = catalog_store.create_scan(path, library_id)
    try:
        if not shutil.which("ffprobe") or not shutil.which("ffmpeg"):
            raise RuntimeError("Install FFmpeg and FFprobe before scanning a library.")

        def progress(discovered, indexed, current_file):
            catalog_store.update_scan_progress(path, scan_id, discovered, indexed, current_file)

        result = scan_media.scan_library_files(
            library["root"], library["content_type"], library["allow_symlinks"],
            include_artwork=False, progress=progress)
        for item in result["entries"]:
            item["portable_metadata"] = read_sidecar(os.path.join(library["root"], *item["relative_path"].split("/")))
        outcome = catalog_store.finish_scan(
            path, library_id, scan_id, result["entries"], result["errors"],
            result["discovered"], result["complete"])
        if logger:
            logger.info("Scanned library %s: %d indexed, %d errors", library["name"],
                        outcome["indexed"], len(outcome["errors"]))
        return outcome
    except Exception as error:
        catalog_store.fail_scan(path, library_id, scan_id, error)
        if logger:
            logger.exception("Library scan failed for %s", library["name"])
        raise


def start_periodic_scans(path, interval_minutes, logger=None):
    """Opt-in polling for filesystem changes; manual scans are always available."""
    try:
        interval_minutes = float(interval_minutes)
    except (TypeError, ValueError):
        return None
    if interval_minutes < 5:
        return None

    def monitor():
        while True:
            time.sleep(interval_minutes * 60)
            for library in catalog_store.list_libraries(path, include_disabled=False):
                if library["managed"]:
                    continue
                try:
                    scan_library(path, library["id"], logger)
                except Exception:
                    if logger:
                        logger.exception("Scheduled scan failed for library %s", library["name"])
    thread = threading.Thread(target=monitor, daemon=True, name="sanflix-library-monitor")
    thread.start()
    return thread
