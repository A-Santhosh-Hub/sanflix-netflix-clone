"""
SANFLIX — Media Scanner
Scans the /media folder, extracts metadata via ffprobe,
generates thumbnails, and outputs database/media_library.json
"""

import os
import sys
import json
import subprocess
import re
import hashlib
import shutil
from pathlib import Path
from generate_thumbnails import generate_thumbnail
from poster_fetcher import artwork_for
from media_utils import AUDIO_EXTENSIONS, MEDIA_EXTENSIONS, VIDEO_EXTENSIONS, atomic_json, contained_path, file_lock

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
MEDIA_DIR = os.path.join(BASE_DIR, "media")
DATABASE_DIR = os.path.join(BASE_DIR, "database")
DATABASE_FILE = os.path.join(DATABASE_DIR, "media_library.json")

# Ensure ffmpeg is in PATH
ffmpeg_path = os.path.join(os.environ.get("LOCALAPPDATA", ""), "ffmpegio", "ffmpeg-downloader", "ffmpeg", "bin")
if os.path.exists(ffmpeg_path) and ffmpeg_path not in os.environ.get("PATH", ""):
    os.environ["PATH"] = ffmpeg_path + os.pathsep + os.environ.get("PATH", "")

def generate_id(filepath):
    """Generate a unique ID from the file path."""
    return hashlib.md5(filepath.encode()).hexdigest()[:12]


def format_duration(seconds):
    """Convert seconds to HH:MM:SS format."""
    if seconds is None or seconds <= 0:
        return "00:00:00"
    hours = int(seconds // 3600)
    minutes = int((seconds % 3600) // 60)
    secs = int(seconds % 60)
    return f"{hours:02d}:{minutes:02d}:{secs:02d}"


def format_size(size_bytes):
    """Convert bytes to human-readable format."""
    if size_bytes < 1024:
        return f"{size_bytes} B"
    elif size_bytes < 1024 ** 2:
        return f"{size_bytes / 1024:.1f} KB"
    elif size_bytes < 1024 ** 3:
        return f"{size_bytes / (1024**2):.1f} MB"
    else:
        return f"{size_bytes / (1024**3):.2f} GB"


def format_bitrate(bitrate):
    """Convert bitrate to human-readable format."""
    if bitrate is None:
        return "Unknown"
    kbps = int(bitrate) / 1000
    if kbps > 1000:
        return f"{kbps/1000:.1f} Mbps"
    return f"{int(kbps)} kbps"


def get_metadata(filepath):
    """Extract video metadata using ffprobe."""
    try:
        cmd = [
            "ffprobe",
            "-v", "quiet",
            "-print_format", "json",
            "-show_format",
            "-show_streams",
            filepath
        ]
        result = subprocess.run(cmd, capture_output=True, text=True, encoding='utf-8', errors='replace', timeout=30)
        if result.returncode != 0:
            return None
        return json.loads(result.stdout)
    except (OSError, subprocess.TimeoutExpired, json.JSONDecodeError) as e:
        print(f"  - Metadata error: {e}")
        return None


def detect_category(filepath, media_root=None, content_type="mixed"):
    """Detect content category from a configured library type or folder structure."""
    explicit = {"movies": "movie", "series": "series", "music": "music", "hub": "hub", "videos": "video"}
    if content_type in explicit:
        return explicit[content_type]
    if Path(filepath).suffix.lower() in AUDIO_EXTENSIONS:
        return 'music'
    rel_path = os.path.relpath(filepath, media_root or MEDIA_DIR).replace("\\", "/")
    parts = rel_path.split("/")

    if len(parts) > 0:
        top_folder = parts[0].lower()
        if top_folder in ("movies", "movie", "films"):
            return "movie"
        elif top_folder in ("series", "shows", "tv", "tvshows"):
            return "series"
        elif top_folder in ("music", "musicvideos", "mv"):
            return "music"
    return "movie"


def detect_series_info(filepath, media_root=None, series_root=False):
    """
    Detect show name, season, and episode from folder structure.
    Expected: media/series/ShowName/Season1/Ep1.mp4
    """
    rel_path = os.path.relpath(filepath, media_root or MEDIA_DIR).replace("\\", "/")
    parts = rel_path.split("/")

    info = {"show": None, "season": 1, "episode": None}

    show_index = 0 if series_root else 1
    if len(parts) > show_index + 1:
        info["show"] = parts[show_index].replace("_", " ").replace("-", " ")

    # Exclude the show folder so numbers in show names are not seasons.
    tail_index = show_index + 1 if info["show"] else len(parts) - 1
    for part in parts[tail_index:]:
        season_match = re.search(r'(?i)(?:^|[\s._-])s(?:eason)?[\s._-]*(\d+)', part)
        if season_match:
            info["season"] = int(season_match.group(1))
            break

    # Look for episode number in filename
    filename = os.path.splitext(parts[-1])[0]
    combined = re.search(r'(?i)s(\d+)[\s._-]*e(\d+)', filename)
    if combined:
        info['season'], info['episode'] = map(int, combined.groups())
    ep_match = re.search(r'(?i)(?:^|[\s._-])e(?:p(?:isode)?)?[\s._-]*(\d+)', filename)
    if ep_match:
        info["episode"] = int(ep_match.group(1))
    else:
        # Try S01E01 format
        se_match = re.search(r'[Ss](\d+)[Ee](\d+)', filename)
        if se_match:
            info["season"] = int(se_match.group(1))
            info["episode"] = int(se_match.group(2))

    if not info['show']:
        prefix = re.split(r'(?i)(?:^|[\s._-])(?:s(?:eason)?[\s._-]*\d+|e(?:p(?:isode)?)?[\s._-]*\d+)', filename, maxsplit=1)[0]
        info['show'] = clean_title(prefix) if prefix.strip(' ._-') else 'Unsorted Series'
    return info


def _frame_rate(stream):
    value = stream.get("avg_frame_rate") or stream.get("r_frame_rate")
    try:
        numerator, denominator = str(value).split("/", 1)
        denominator = float(denominator)
        return round(float(numerator) / denominator, 3) if denominator else None
    except (TypeError, ValueError, ZeroDivisionError):
        try:
            return round(float(value), 3)
        except (TypeError, ValueError):
            return None


def _stream_tracks(metadata, codec_type):
    tracks = []
    for stream in metadata.get("streams", []):
        if stream.get("codec_type") != codec_type:
            continue
        if codec_type == "video" and stream.get("disposition", {}).get("attached_pic"):
            continue
        tags = stream.get("tags") if isinstance(stream.get("tags"), dict) else {}
        track = {
            "index": stream.get("index"), "codec": stream.get("codec_name"),
            "language": tags.get("language"), "title": tags.get("title"),
            "default": bool((stream.get("disposition") or {}).get("default")),
        }
        if codec_type == "audio":
            track.update(channels=stream.get("channels"), channel_layout=stream.get("channel_layout"),
                         sample_rate=stream.get("sample_rate"))
        tracks.append({key: value for key, value in track.items() if value is not None})
    return tracks


def scan_file(filepath, media_root, content_type="mixed", *, series_root=False, include_artwork=True):
    """Extract one catalog record while preserving the source file byte-for-byte."""
    metadata = get_metadata(filepath)
    streams = metadata.get("streams", []) if metadata else []
    if not metadata or not any(stream.get("codec_type") in {"video", "audio"} for stream in streams):
        return None
    ext = Path(filepath).suffix.lower()
    audio_only = ext in AUDIO_EXTENSIONS
    fmt = metadata.get("format", {})
    duration = None
    try:
        duration = float(fmt.get("duration")) if fmt.get("duration") else None
    except (ValueError, TypeError):
        pass
    try:
        bitrate = int(fmt.get("bit_rate")) if fmt.get("bit_rate") else None
    except (ValueError, TypeError):
        bitrate = None
    video_stream = next((stream for stream in streams if stream.get("codec_type") == "video"
                         and not stream.get("disposition", {}).get("attached_pic")), {})
    resolution = "Audio" if audio_only else "Unknown"
    if not audio_only and video_stream.get("width") and video_stream.get("height"):
        resolution = f"{video_stream['width']}x{video_stream['height']}"
    codec = video_stream.get("codec_name", "Unknown")
    if audio_only:
        codec = next((stream.get("codec_name", "Unknown") for stream in streams
                      if stream.get("codec_type") == "audio"), "Unknown")
    relative = os.path.relpath(filepath, media_root).replace("\\", "/")
    filename = os.path.basename(filepath)
    category = detect_category(filepath, media_root, content_type)
    file_size = os.path.getsize(filepath)
    thumbnail = None if audio_only else generate_thumbnail(filepath, duration_seconds=duration)
    format_tags = fmt.get("tags") if isinstance(fmt.get("tags"), dict) else {}
    technical = {
        "container": fmt.get("format_name"), "video_codec": video_stream.get("codec_name"),
        "resolution": resolution, "frame_rate": _frame_rate(video_stream) if video_stream else None,
        "duration_seconds": duration, "bitrate": bitrate, "audio_tracks": _stream_tracks(metadata, "audio"),
        "subtitle_tracks": _stream_tracks(metadata, "subtitle"), "format_tags": format_tags,
    }
    entry = {
        "id": generate_id(relative), "title": clean_title(filename), "filename": filename,
        "duration": format_duration(duration) if duration else "Unknown", "duration_seconds": duration or 0,
        "resolution": resolution, "bitrate": format_bitrate(bitrate), "codec": codec,
        "size": format_size(file_size), "size_bytes": file_size, "thumbnail": thumbnail,
        "category": category, "media_type": "audio" if audio_only else "video",
        "technical": technical, "embedded_metadata": {
            key: value for key, value in {
                "title": format_tags.get("title"), "original_title": format_tags.get("original_title"),
                "description": format_tags.get("comment") or format_tags.get("description"),
                "year": format_tags.get("date") or format_tags.get("year"),
                "genre": format_tags.get("genre"), "language": format_tags.get("language"),
            }.items() if value not in (None, "")
        },
        "mtime_ns": os.stat(filepath).st_mtime_ns,
    }
    if category == "series":
        series_info = detect_series_info(filepath, media_root, series_root=series_root)
        entry.update(show=series_info["show"], season=series_info["season"], episode=series_info["episode"])
        if series_info["show"]:
            entry["title"] = f"Episode {series_info['episode']}" if series_info["episode"] else clean_title(filename)
    if include_artwork and not audio_only:
        entry.update(artwork_for(entry))
    return entry


def scan_library_files(root, content_type="mixed", allow_symlinks=False, *, include_artwork=False, progress=None):
    """Walk one configured root, returning items and errors without changing media."""
    root = os.path.realpath(root)
    if not os.path.isdir(root):
        raise FileNotFoundError("The configured library path is unavailable.")
    discovered, entries, errors, seen_directories = 0, [], [], set()
    def walk_error(error):
        errors.append(f"{os.path.basename(error.filename or root)}: {error.strerror or error}")
    for directory, dirs, files in os.walk(root, topdown=True, followlinks=bool(allow_symlinks), onerror=walk_error):
        real_directory = os.path.realpath(directory)
        if not allow_symlinks:
            try:
                if os.path.commonpath([root, real_directory]) != root:
                    dirs[:] = []
                    continue
            except ValueError:
                dirs[:] = []
                continue
        elif real_directory in seen_directories:
            dirs[:] = []
            continue
        seen_directories.add(real_directory)
        dirs[:] = sorted(name for name in dirs if not name.startswith(".") and
                         (allow_symlinks or not os.path.islink(os.path.join(directory, name))))
        for filename in sorted(files):
            if filename.startswith(".") or Path(filename).suffix.lower() not in MEDIA_EXTENSIONS:
                continue
            filepath = os.path.join(directory, filename)
            if os.path.islink(filepath) and not allow_symlinks:
                continue
            relative = os.path.relpath(filepath, root).replace("\\", "/")
            discovered += 1
            if progress and (discovered == 1 or discovered % 10 == 0):
                progress(discovered, len(entries), relative)
            try:
                category = content_type
                entry = scan_file(filepath, root, category, series_root=content_type == "series",
                                  include_artwork=include_artwork)
                if entry is None:
                    errors.append(f"{relative}: FFprobe could not read this media file.")
                    continue
                entry["relative_path"] = relative
                entries.append(entry)
                if progress and discovered % 10 == 0:
                    progress(discovered, len(entries), relative)
            except (OSError, subprocess.TimeoutExpired, ValueError) as error:
                errors.append(f"{relative}: {error}")
    return {"entries": entries, "errors": errors, "discovered": discovered,
            "complete": not errors}


def clean_title(filename):
    """Generate a clean title from filename."""
    name = os.path.splitext(filename)[0]
    # Remove common patterns like S01E01, resolution, codec info
    name = re.sub(r'[Ss]\d+[Ee]\d+', '', name)
    name = re.sub(r'\b(1080p|720p|480p|2160p|4k|x264|x265|hevc|aac|bluray|webrip|hdtv)\b', '', name, flags=re.IGNORECASE)
    # Replace separators with spaces
    name = re.sub(r'[._\-\[\]\(\)]', ' ', name)
    name = re.sub(r'\s+', ' ', name).strip()
    return name if name else filename


def scan_media():
    """Serialize both server-triggered and standalone scans across processes."""
    with file_lock(os.path.join(DATABASE_DIR, '.scan.lock')):
        return _scan_media()


def _scan_media():
    """Scan the media directory and build the library."""
    print("=" * 60)

    if not shutil.which('ffprobe') or not shutil.which('ffmpeg'):
        raise RuntimeError('Install FFmpeg and FFprobe before scanning. Existing catalog was kept.')
    print("  SANFLIX Media Scanner")
    print("=" * 60)

    if not os.path.exists(MEDIA_DIR):
        os.makedirs(MEDIA_DIR, exist_ok=True)
        os.makedirs(os.path.join(MEDIA_DIR, "movies"), exist_ok=True)
        os.makedirs(os.path.join(MEDIA_DIR, "series"), exist_ok=True)
        os.makedirs(os.path.join(MEDIA_DIR, "music"), exist_ok=True)
        print(f"\n[+] Created media directories at: {MEDIA_DIR}")
        print("   Place your video files in:")
        print("     media/movies/    - for movies")
        print("     media/series/    - for TV series")
        print("     media/music/     - for music videos")

    library = []
    video_count = 0

    print(f"\n[*] Scanning: {MEDIA_DIR}\n")

    for root, dirs, files in os.walk(MEDIA_DIR):
        dirs[:] = sorted(d for d in dirs if not d.startswith('.') and not os.path.islink(os.path.join(root, d)))
        for filename in sorted(files):
            ext = os.path.splitext(filename)[1].lower()
            if filename.startswith('.') or ext not in MEDIA_EXTENSIONS:
                continue

            filepath = os.path.join(root, filename)
            try:
                contained_path(MEDIA_DIR, filepath)
            except ValueError:
                continue
            rel_path = os.path.relpath(filepath, BASE_DIR).replace("\\", "/")
            video_count += 1

            print(f"[{video_count}] {filename}")

            # Get metadata
            metadata = get_metadata(filepath)
            if not metadata or not any(s.get('codec_type') in {'video', 'audio'} for s in metadata.get('streams', [])):
                print('  - Skipping unreadable media')
                continue
            category = detect_category(filepath)

            # Extract info from ffprobe
            duration = None
            resolution = "Unknown"
            bitrate = None
            codec = "Unknown"

            if metadata:
                # Duration
                fmt = metadata.get("format", {})
                dur_str = fmt.get("duration")
                if dur_str:
                    try:
                        duration = float(dur_str)
                    except ValueError:
                        pass

                # Bitrate from format
                br = fmt.get("bit_rate")
                if br:
                    try:
                        bitrate = int(br)
                    except ValueError:
                        pass

                # Video stream info
                for stream in metadata.get("streams", []):
                    if stream.get("codec_type") == "video" and not stream.get('disposition', {}).get('attached_pic'):
                        w = stream.get("width")
                        h = stream.get("height")
                        if w and h:
                            resolution = f"{w}x{h}"
                        codec = stream.get("codec_name", "Unknown")
                        break

            audio_only = ext in AUDIO_EXTENSIONS
            if audio_only:
                codec = next((s.get('codec_name', 'Unknown') for s in metadata.get('streams', [])
                              if s.get('codec_type') == 'audio'), 'Unknown')
                resolution = 'Audio'

            # File size
            file_size = os.path.getsize(filepath)

            # Generate thumbnail
            thumbnail = None if audio_only else generate_thumbnail(filepath, duration_seconds=duration)

            # Build entry
            entry = {
                "id": generate_id(rel_path),
                "title": clean_title(filename),
                "file": rel_path,
                "filename": filename,
                "duration": format_duration(duration) if duration else "Unknown",
                "duration_seconds": duration or 0,
                "resolution": resolution,
                "bitrate": format_bitrate(bitrate),
                "codec": codec,
                "size": format_size(file_size),
                "size_bytes": file_size,
                "thumbnail": thumbnail,
                "category": category,
                "media_type": 'audio' if audio_only else 'video',
                "technical": {
                    "container": metadata.get("format", {}).get("format_name"),
                    "video_codec": next((stream.get("codec_name") for stream in metadata.get("streams", [])
                                          if stream.get("codec_type") == "video" and not stream.get('disposition', {}).get('attached_pic')), None),
                    "resolution": resolution,
                    "frame_rate": next((_frame_rate(stream) for stream in metadata.get("streams", [])
                                         if stream.get("codec_type") == "video" and not stream.get('disposition', {}).get('attached_pic')), None),
                    "duration_seconds": duration,
                    "bitrate": bitrate,
                    "audio_tracks": _stream_tracks(metadata, "audio"),
                    "subtitle_tracks": _stream_tracks(metadata, "subtitle"),
                    "format_tags": metadata.get("format", {}).get("tags", {}),
                },
                "embedded_metadata": {
                    key: value for key, value in {
                        "title": metadata.get("format", {}).get("tags", {}).get("title"),
                        "original_title": metadata.get("format", {}).get("tags", {}).get("original_title"),
                        "description": metadata.get("format", {}).get("tags", {}).get("comment") or metadata.get("format", {}).get("tags", {}).get("description"),
                        "year": metadata.get("format", {}).get("tags", {}).get("date") or metadata.get("format", {}).get("tags", {}).get("year"),
                        "genre": metadata.get("format", {}).get("tags", {}).get("genre"),
                        "language": metadata.get("format", {}).get("tags", {}).get("language"),
                    }.items() if value not in (None, "")
                }
            }

            # Series-specific info
            if category == "series":
                series_info = detect_series_info(filepath)
                entry["show"] = series_info["show"]
                entry["season"] = series_info["season"]
                entry["episode"] = series_info["episode"]
                if series_info["show"]:
                    entry["title"] = f"Episode {series_info['episode']}" if series_info["episode"] else clean_title(filename)

            if not audio_only:
                entry.update(artwork_for(entry))

            library.append(entry)
            print(f"  + {category} | {resolution} | {format_duration(duration) if duration else 'Unknown'}")
            print()

    # Save library
    os.makedirs(DATABASE_DIR, exist_ok=True)
    atomic_json(DATABASE_FILE, library)

    print("=" * 60)
    print(f"  Scan complete!")
    print(f"  Videos found: {video_count}")
    print(f"  Database saved: {DATABASE_FILE}")
    print("=" * 60)

    return library


if __name__ == "__main__":
    if hasattr(sys.stdout, 'reconfigure'):
        sys.stdout.reconfigure(encoding='utf-8', errors='replace')
    scan_media()
