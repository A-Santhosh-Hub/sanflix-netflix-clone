"""Portable media metadata import/export helpers.

SANFLIX uses a JSON sidecar for fields that containers cannot reliably store,
and reads common Kodi-style NFO fields when present. Embedded tags are treated
as a source of suggestions; user playback state is never written here.
"""

import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import xml.etree.ElementTree as ET

from media_utils import atomic_json

PORTABLE_FIELDS = (
    "title", "original_title", "description", "year", "genre", "director",
    "cast", "content_rating", "language", "artwork", "custom", "media_type",
    "show", "season", "episode", "tags",
)
EMBEDDED_KEYS = {
    "title": "title", "original_title": "original_title", "description": "comment",
    "year": "date", "genre": "genre", "language": "language",
}


def sidecar_paths(media_path):
    media_path = Path(media_path)
    return Path(str(media_path) + ".sanflix.json"), media_path.with_suffix(".nfo")


def _first_text(node, names):
    for name in names:
        child = node.find(name)
        if child is not None and child.text and child.text.strip():
            return child.text.strip()
    return None


def read_nfo(path):
    try:
        root = ET.parse(path).getroot()
    except (OSError, ET.ParseError):
        return {}
    result = {}
    for key, names in {
        "title": ("title",), "original_title": ("originaltitle", "original_title"),
        "description": ("plot", "outline", "description"), "year": ("year",),
        "content_rating": ("mpaa", "certification"), "language": ("language",),
        "director": ("director",),
    }.items():
        value = _first_text(root, names)
        if value:
            result[key] = value
    result["genre"] = [node.text.strip() for node in root.findall("genre") if node.text and node.text.strip()]
    result["cast"] = [node.text.strip() for node in root.findall(".//actor/name") if node.text and node.text.strip()]
    return {key: value for key, value in result.items() if value not in (None, [], "")}


def read_sidecar(media_path):
    sidecar, nfo = sidecar_paths(media_path)
    try:
        value = json.loads(sidecar.read_text(encoding="utf-8"))
        if isinstance(value, dict):
            metadata = value.get("metadata", value)
            if isinstance(metadata, dict):
                return {key: val for key, val in metadata.items() if key in PORTABLE_FIELDS}
    except (OSError, ValueError, TypeError):
        pass
    return read_nfo(nfo)


def embedded_metadata(item):
    technical = item.get("technical") if isinstance(item.get("technical"), dict) else {}
    tags = technical.get("format_tags") if isinstance(technical.get("format_tags"), dict) else {}
    normalized = {str(key).lower(): value for key, value in tags.items()}
    result = {}
    for field, embedded_key in EMBEDDED_KEYS.items():
        value = normalized.get(embedded_key) or normalized.get(field)
        if value not in (None, ""):
            result[field] = value
    return result


def preview(item, media_path, database_metadata=None):
    """Return source values and field-level disagreements without writing files."""
    database_metadata = dict(database_metadata or {})
    sidecar = read_sidecar(media_path)
    embedded = embedded_metadata(item)
    sources = {"catalog": database_metadata, "sidecar": sidecar, "embedded": embedded}
    fields = sorted(set().union(*(source.keys() for source in sources.values())))
    resolved, conflicts = {}, []
    for field in fields:
        values = {name: data[field] for name, data in sources.items() if data.get(field) not in (None, "", [], {})}
        if not values:
            continue
        selected = next((name for name in ("catalog", "sidecar", "embedded") if name in values), None)
        resolved[field] = values[selected]
        if len({json.dumps(value, sort_keys=True, ensure_ascii=False) for value in values.values()}) > 1:
            conflicts.append({"field": field, "values": values, "preferred_source": selected})
    return {"sources": sources, "resolved": resolved, "conflicts": conflicts}


def metadata_for_import(item, media_path, source, database_metadata=None):
    result = preview(item, media_path, database_metadata)
    if source not in {"sidecar", "embedded", "resolved"}:
        raise ValueError("Choose sidecar, embedded, or resolved metadata.")
    selected = result["resolved"] if source == "resolved" else result["sources"][source]
    return {key: value for key, value in selected.items() if key in PORTABLE_FIELDS}


def export_json(media_path, metadata, item_id=None):
    target, _ = sidecar_paths(media_path)
    payload = {"schema": "sanflix.media-metadata.v1", "metadata": {
        key: value for key, value in metadata.items() if key in PORTABLE_FIELDS
    }}
    if item_id:
        payload["item_id"] = item_id
    atomic_json(target, payload)
    return str(target)


def export_nfo(media_path, metadata):
    _, target = sidecar_paths(media_path)
    root = ET.Element("movie")
    scalar_fields = {
        "title": "title", "original_title": "originaltitle", "description": "plot",
        "year": "year", "content_rating": "mpaa", "language": "language",
        "director": "director",
    }
    for field, element_name in scalar_fields.items():
        value = metadata.get(field)
        if value not in (None, ""):
            ET.SubElement(root, element_name).text = str(value)
    for field, element_name in (("genre", "genre"), ("tags", "tag")):
        values = metadata.get(field) or []
        if isinstance(values, str):
            values = [part.strip() for part in values.split(",") if part.strip()]
        for value in values:
            ET.SubElement(root, element_name).text = str(value)
    cast = metadata.get("cast") or []
    if isinstance(cast, str):
        cast = [part.strip() for part in cast.split(",") if part.strip()]
    for name in cast:
        actor = ET.SubElement(root, "actor")
        ET.SubElement(actor, "name").text = str(name)
    tree = ET.ElementTree(root)
    fd, temporary = tempfile.mkstemp(prefix="." + target.name, suffix=".tmp", dir=target.parent)
    try:
        with os.fdopen(fd, "wb") as stream:
            tree.write(stream, encoding="utf-8", xml_declaration=True)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, target)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)
    return str(target)


def export_metadata(media_path, metadata, fmt="json", item_id=None):
    if fmt == "json":
        return export_json(media_path, metadata, item_id)
    if fmt == "nfo":
        return export_nfo(media_path, metadata)
    raise ValueError("Choose JSON sidecar or NFO export.")


def embedded_write_supported(media_path):
    return Path(media_path).suffix.lower() in {".mp4", ".m4v", ".mkv", ".mov"} and bool(shutil.which("ffmpeg"))


def write_embedded(media_path, metadata):
    """Remux supported containers with stream copy; never re-encode media."""
    media_path = Path(media_path)
    if not embedded_write_supported(media_path):
        raise ValueError("Embedded metadata writing is not supported for this container.")
    fd, temporary = tempfile.mkstemp(prefix=".sanflix-metadata-", suffix=media_path.suffix, dir=str(media_path.parent))
    os.close(fd)
    try:
        command = ["ffmpeg", "-nostdin", "-v", "error", "-i", str(media_path), "-map", "0", "-c", "copy"]
        for key, value in (("title", metadata.get("title")), ("comment", metadata.get("description")),
                           ("date", metadata.get("year")), ("genre", metadata.get("genre")),
                           ("language", metadata.get("language"))):
            if value not in (None, "", [], {}):
                if isinstance(value, (list, tuple)):
                    value = ", ".join(str(part) for part in value)
                command.extend(["-metadata", key + "=" + str(value)])
        command.extend(["-y", temporary])
        result = subprocess.run(command, capture_output=True, text=True, timeout=300)
        if result.returncode or not os.path.isfile(temporary) or os.path.getsize(temporary) == 0:
            raise RuntimeError("FFmpeg could not safely write this container's metadata.")
        before_size = media_path.stat().st_size
        if os.path.getsize(temporary) < max(1024, before_size // 2):
            raise RuntimeError("The remuxed file was unexpectedly small; original media was kept.")
        os.replace(temporary, media_path)
        return {"path": str(media_path), "size_bytes": media_path.stat().st_size, "mode": "stream-copy"}
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)
