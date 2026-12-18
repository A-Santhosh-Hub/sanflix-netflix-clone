"""Path validation and explicit filesystem operations for media libraries."""

import os
from pathlib import Path, PurePosixPath
import re

from media_utils import MEDIA_EXTENSIONS, contained_path

VIRTUAL_PATH = re.compile(r"^@([a-f0-9]{8,32})/(.+)$")


def _safe_relative(relative_path):
    if not isinstance(relative_path, str) or not relative_path or "\\" in relative_path:
        raise ValueError("Choose a relative path inside the library.")
    path = PurePosixPath(relative_path)
    if path.is_absolute() or any(part in {"", ".", ".."} for part in path.parts):
        raise ValueError("Choose a relative path inside the library.")
    return path.as_posix()


def resolve_in_library(library, relative_path, must_exist=True):
    """Resolve a library-relative path and enforce its configured symlink policy."""
    relative_path = _safe_relative(relative_path)
    root = os.path.realpath(library["root"])
    candidate = os.path.join(root, *PurePosixPath(relative_path).parts)
    resolved = os.path.realpath(candidate)
    if not library.get("allow_symlinks"):
        try:
            if os.path.commonpath([root, resolved]) != root:
                raise ValueError("The requested path leaves its media library.")
        except ValueError:
            raise ValueError("The requested path leaves its media library.") from None
        current = root
        for component in PurePosixPath(relative_path).parts:
            current = os.path.join(current, component)
            if os.path.islink(current):
                target = os.path.realpath(current)
                try:
                    if os.path.commonpath([root, target]) != root:
                        raise ValueError("Symlinks outside this library are disabled.")
                except ValueError:
                    raise ValueError("Symlinks outside this library are disabled.") from None
    if must_exist and not os.path.exists(resolved):
        raise FileNotFoundError("The media file is no longer available.")
    return resolved


def resolve_item(item, libraries, base_dir, media_dir):
    """Resolve the opaque catalog file field without exposing a library root."""
    file_ref = item.get("file")
    if not isinstance(file_ref, str) or not file_ref:
        raise FileNotFoundError("The media file is not available.")
    virtual = VIRTUAL_PATH.fullmatch(file_ref)
    if virtual:
        library = next((row for row in libraries if row["id"] == virtual.group(1)), None)
        if not library or not library.get("enabled"):
            raise FileNotFoundError("The media library is unavailable.")
        path = resolve_in_library(library, virtual.group(2))
    else:
        # Existing installations use repository-relative paths in media_library.json.
        try:
            path = contained_path(media_dir, os.path.join(base_dir, file_ref))
        except ValueError:
            raise PermissionError("The media path leaves the managed library.") from None
        relative = Path(os.path.relpath(path, os.path.realpath(media_dir))).parts
        if any(part.startswith(".") for part in relative):
            raise FileNotFoundError("Hidden and temporary media files are not served.")
        if not os.path.isfile(path):
            raise FileNotFoundError("The media file is no longer available.")
    if Path(path).suffix.lower() not in MEDIA_EXTENSIONS or not os.path.isfile(path):
        raise FileNotFoundError("The media file is no longer available.")
    return path


def rename_in_library(library, relative_path, new_name):
    """Rename one media file explicitly, never replacing an existing path."""
    relative_path = _safe_relative(relative_path)
    new_name = str(new_name or "").strip()
    if not new_name or new_name in {".", ".."} or "/" in new_name or "\\" in new_name:
        raise ValueError("Enter a filename without a directory path.")
    if Path(new_name).suffix.lower() != Path(relative_path).suffix.lower():
        raise ValueError("Keep the file's existing extension.")
    current = resolve_in_library(library, relative_path)
    if os.path.islink(current):
        raise ValueError("Renaming symlinked media files is disabled.")
    destination_relative = (PurePosixPath(relative_path).parent / new_name).as_posix()
    destination = resolve_in_library(library, destination_relative, must_exist=False)
    if os.path.exists(destination):
        raise FileExistsError("A file with that name already exists.")
    os.rename(current, destination)
    return relative_path, destination_relative


def rename_directory_in_library(library, relative_path, new_name):
    relative_path = _safe_relative(relative_path)
    new_name = str(new_name or "").strip()
    if not new_name or new_name in {".", ".."} or "/" in new_name or "\\" in new_name:
        raise ValueError("Enter a directory name without a path.")
    current = resolve_in_library(library, relative_path)
    if not os.path.isdir(current) or os.path.islink(current):
        raise ValueError("Choose a real directory inside the library.")
    destination_relative = (PurePosixPath(relative_path).parent / new_name).as_posix()
    destination = resolve_in_library(library, destination_relative, must_exist=False)
    if os.path.exists(destination):
        raise FileExistsError("A directory with that name already exists.")
    os.rename(current, destination)
    return relative_path, destination_relative
