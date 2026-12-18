# Media libraries and catalog management

SANFLIX can index videos in directories mounted on the server. Add each mount in **Manage library → Libraries**, set its content type, and select **Scan**. The configured root is stored by the admin interface; viewers receive only a library name and a library-relative catalog reference.

## Docker bind mounts

The included `docker-compose.yml` demonstrates read-only movie, TV, and collection mounts. Start with `docker compose up --build`, then configure `/media/movies`, `/media/tv`, and `/media/collections` in SANFLIX. Keep the database, thumbnails, and HLS cache on persistent writable volumes. Read-only media mounts can be browsed and streamed without copying or modifying their files.

```yaml
services:
  sanflix:
    volumes:
      - /mnt/media/movies:/media/movies:ro
      - /mnt/media/tv:/media/tv:ro
      - /mnt/media/collections:/media/collections:ro
```

For a writable mount, change the Docker suffix to `:rw` and enable **Allow explicit file and metadata changes** for that library in SANFLIX. The application still performs physical changes only through explicit admin actions. Library synchronization never removes, moves, or renames source files.

External mount roots are resolved and traversal is rejected. Symlinks are skipped during scans by default; enable **Allow following symlinks outside this library** only when that behavior is intended. A path that resolves outside a library cannot be served unless the setting was explicitly enabled.

Set `SANFLIX_LIBRARY_SCAN_INTERVAL_MINUTES` to `5` or greater to enable periodic scans. It defaults to `0`, which leaves scanning manual and avoids repeated FFprobe work on large libraries. Periodic scans are serialized per library and retain the last catalog entries if a scan is incomplete. A manual rescan is always available in the library manager.

## Catalog and database migration

The existing `database/media_library.json` remains supported for SANFLIX-managed media and is not rewritten by adding an external library. A new `database/media_catalog.sqlite3` stores library settings, external catalog records, scan history, metadata overrides, tag categories and associations, and curated channels. SQLite uses `PRAGMA user_version` migrations; the current initial schema is version 1. Removing a library deletes its SANFLIX catalog configuration and relationships only, and leaves its directory contents untouched.

Library-scoped media references use an opaque library ID and relative path, so API clients and stream URLs do not need the host mount path. Stable external item IDs are retained across rescans and explicit renames. The existing media IDs and progress keys for managed media keep their original path-based format.

## Metadata sources and portability

SANFLIX reads FFprobe format tags, adjacent JSON sidecars, and common Kodi-style `.nfo` fields. Conflict preview uses this precedence: SANFLIX database edits, JSON or NFO sidecar, then embedded container tags. An import can apply the resolved value or a chosen source to SANFLIX metadata. Playback progress and preferences remain in their existing user-specific stores.

The portable sidecar format is `<filename>.<extension>.sanflix.json`, for example `Film.mkv.sanflix.json`. It carries custom fields that containers do not reliably support. NFO export provides common title, plot, year, genre, director, rating, language, cast, and tag fields for compatible media managers. FFprobe technical details, including video and audio codecs, frame rate, duration, audio languages, subtitle tracks, and file size, remain catalog information.

Embedded metadata writes are offered for MP4, M4V, MKV, and MOV when FFmpeg is available. SANFLIX stream-copies the container without re-encoding, writes to a temporary file, and replaces the original only after a successful output. The admin flow previews sources and asks for explicit confirmation. Unsupported or failed embedded writes fall back to a JSON sidecar when the library is writable.

## Tags and channels

Tag categories are stored as editable values and include Genre, Mood, Theme, Collection, Audience, and Custom initially. Tags can be assigned to multiple items in one operation. The discovery filters combine search, media type, library, channel, and multiple tags with Any or All matching.

Channels are ordered collections of catalog item IDs. They do not create or duplicate media files and can include items from any configured library. Hidden channels stay out of viewer browsing but remain available to admins.
