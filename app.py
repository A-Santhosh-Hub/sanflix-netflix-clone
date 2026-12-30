"""Sanflix: local browsing, sharing, and persistent media streaming."""
import gzip
import hashlib
import ipaddress
import json
import math
import mimetypes
import os
from pathlib import Path, PurePosixPath
import re
import secrets
import socket
import sys
import subprocess
import tempfile
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from types import SimpleNamespace
from datetime import timedelta
from html import unescape as html_unescape
from io import BytesIO
import urllib.error
import urllib.request
from urllib.parse import urlencode, urlsplit

from flask import Flask, Response, abort, jsonify, redirect, request, send_file, send_from_directory, session
from flask.sessions import SecureCookieSessionInterface
from werkzeug.exceptions import HTTPException
from werkzeug.security import check_password_hash, generate_password_hash
from werkzeug.utils import secure_filename
import hls_manager
import hubroom
import localgram
import catalog_store
import media_file_service
import media_library_service
import media_preview
import metadata_service
import modern_ui
import security_config
import youtube_stream
import youtube_catalog
from media_utils import (
    AUDIO_EXTENSIONS, IMAGE_EXTENSIONS, MEDIA_EXTENSIONS, VIDEO_EXTENSIONS,
    atomic_json, contained_path, estimated_added_at, fingerprint, is_photo_item, media_id as catalog_media_id, read_json,
)
from generate_thumbnails import render_photo_jpeg

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
MEDIA_DIR = os.path.join(BASE_DIR, 'media')
THUMBNAILS_DIR = os.path.join(BASE_DIR, 'thumbnails')
DATABASE_FILE = os.path.join(BASE_DIR, 'database', 'media_library.json')
HLS_DIR = os.path.join(BASE_DIR, 'hls_cache')
# Live compatibility encoding must leave enough headroom for real-time playback.
# Original/direct video and prepared HLS retain their existing resolution.
LIVE_MAX_HEIGHT = 1080
LIVE_VIDEO_FILTER = ('scale=w=min(1920\\,iw):h=min(1080\\,ih):'
                     'force_original_aspect_ratio=decrease:force_divisible_by=2')
ffmpeg_path = os.path.join(os.environ.get('LOCALAPPDATA', ''), 'ffmpegio', 'ffmpeg-downloader', 'ffmpeg', 'bin')
if os.path.isdir(ffmpeg_path) and ffmpeg_path not in os.environ.get('PATH', ''):
    os.environ['PATH'] = ffmpeg_path + os.pathsep + os.environ.get('PATH', '')

security_config.load_env_file(os.environ.get('SANFLIX_ENV_FILE') or os.path.join(BASE_DIR, 'sanflix.env'), os.environ)
try:
    _settings = security_config.load(os.environ)
except security_config.ConfigError as _error:
    if __name__ == '__main__':
        print(_error)
        sys.exit(2)
    raise

app = Flask(__name__)
app.config.update(
    SANFLIX_APP_NAME=os.environ.get('SANFLIX_APP_NAME', '').strip() or 'Sanflix',
    MAX_CONTENT_LENGTH=10 * 1024 ** 3,
    SECRET_KEY=_settings.secret_key,
    SESSION_COOKIE_HTTPONLY=True, SESSION_COOKIE_SAMESITE='Lax',
    # Forces Secure cookies everywhere. Otherwise Secure is set per request when HTTPS is verifiable.
    SESSION_COOKIE_SECURE=os.environ.get('SANFLIX_HTTPS_ONLY') == '1',
    PERMANENT_SESSION_LIFETIME=timedelta(hours=12),
    VIEW_PASSWORD_HASH=generate_password_hash(_settings.view_password),
    # Opt in only when cloudflared runs on this computer; the peer must then be loopback.
    TRUSTED_PROXY=os.environ.get('SANFLIX_TRUSTED_PROXY', '').strip().lower() == 'cloudflare',
    # Passwordless viewing on this computer's own browser (localhost). "off" requires sign-in there too.
    LOCAL_BYPASS=os.environ.get('SANFLIX_LOCAL_BYPASS', 'on').strip().lower() not in {'off', '0', 'false', 'no'},
    # Who may create sharing links: "admin" (default) or "viewers" (anyone signed in).
    HUB_LIMITS=hubroom.limits_from_environment(os.environ),
    SHARE_CREATORS='viewers' if os.environ.get('SANFLIX_SHARE_CREATORS', '').strip().lower() == 'viewers' else 'admin',
    HLS_MAX_PENDING=4,
)
_dev_generated = dict(_settings.generated)
del _settings
modern_ui.init_app(app)
_library_cache = {'data': None, 'mtime': None, 'etag': None}
_library_lock = threading.Lock()
_codec_cache = {}
_login_failures = {}
_login_lock = threading.Lock()
_hls_jobs = {}
_hls_lock = threading.Lock()
_hls_executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix='sanflix-hls')
_scan_lock = threading.Lock()
_scan_requested = False
_scan_running = False
_scan_error = None
_library_scan_threads = {}
_library_scan_lock = threading.Lock()

def csrf_token():
    if 'csrf_token' not in session:
        session['csrf_token'] = secrets.token_hex(24)
    return session['csrf_token']

app.context_processor(lambda: {
    'app_name': app.config['SANFLIX_APP_NAME'],
    'csrf_token': csrf_token,
})

def peer_is_loopback():
    try:
        return ipaddress.ip_address(request.remote_addr or '').is_loopback
    except ValueError:
        return False

def trusted_proxy_request():
    """Forwarding headers are believed only when enabled AND the direct peer is this computer."""
    return bool(app.config.get('TRUSTED_PROXY')) and peer_is_loopback()

def client_ip():
    peer = request.remote_addr or 'unknown'
    if trusted_proxy_request():
        try:
            return str(ipaddress.ip_address(request.headers.get('CF-Connecting-IP', '').strip()))
        except ValueError:
            pass
    return peer

def request_is_https():
    if request.is_secure:
        return True
    if trusted_proxy_request():
        if request.headers.get('X-Forwarded-Proto', '').split(',')[0].strip().lower() == 'https':
            return True
        return '"scheme":"https"' in request.headers.get('CF-Visitor', '').replace(' ', '').lower()
    return False

class SanflixSessionInterface(SecureCookieSessionInterface):
    def get_cookie_secure(self, app):
        return bool(app.config.get('SESSION_COOKIE_SECURE')) or request_is_https()

app.session_interface = SanflixSessionInterface()
_revoked = {'stamp': None, 'data': {}}
_revoked_lock = threading.Lock()

def revoked_file():
    return os.path.join(BASE_DIR, 'database', 'revoked_sessions.json')

def revoked_sessions():
    """Persisted so logout stays effective across restarts; entries expire with the session."""
    path = revoked_file()
    try:
        stat = os.stat(path)
        stamp = (path, stat.st_mtime_ns, stat.st_size)
    except OSError:
        return {}
    if _revoked['stamp'] != stamp:
        try:
            data = read_json(path)
        except (OSError, ValueError):
            return _revoked['data']
        cutoff = time.time() - app.config['PERMANENT_SESSION_LIFETIME'].total_seconds() - 3600
        recent = {}
        if isinstance(data, dict):
            recent = {k: v for k, v in data.items() if isinstance(v, (int, float)) and v > cutoff}
        _revoked.update(stamp=stamp, data=recent)
    return _revoked['data']

def revoke_session(sid):
    with _revoked_lock:
        data = dict(revoked_sessions())
        data[sid] = time.time()
        try:
            atomic_json(revoked_file(), data)
        except OSError:
            app.logger.exception('Could not record the signed-out session')

def start_session(*, admin=False):
    """Give every sign-in a new server-checked session ID (also prevents session fixation)."""
    old = session.get('sid')
    if old:
        revoke_session(old)
    session['sid'] = secrets.token_hex(16)
    session['viewer'] = True
    if admin:
        session['admin'] = True
    session.permanent = True

PROXY_HEADER_NAMES = {'forwarded', 'via', 'x-real-ip', 'true-client-ip', 'cdn-loop'}
PROXY_HEADER_PREFIXES = ('cf-', 'x-forwarded-')

def has_proxy_headers():
    """Any sign the request passed through a proxy or tunnel. A direct browser never sends these."""
    return any(name.lower() in PROXY_HEADER_NAMES or name.lower().startswith(PROXY_HEADER_PREFIXES)
               for name in request.headers.keys())

def is_local_request():
    """Streaming preference only; LAN membership does not grant authorization."""
    if has_proxy_headers():
        return False
    try:
        address = ipaddress.ip_address(request.remote_addr or '')
        return address.is_loopback or any(address in ipaddress.ip_network(net) for net in
                                         ('10.0.0.0/8', '192.168.0.0/16', '172.16.0.0/12'))
    except (ValueError, TypeError):
        return False

def is_trusted_local_browser():
    """The only passwordless path: this computer's own loopback connection, addressed as localhost."""
    if not app.config.get('LOCAL_BYPASS', True):
        return False
    try:
        return (is_local_request() and ipaddress.ip_address(request.remote_addr or '').is_loopback
                and urlsplit(request.host_url).hostname in {'localhost', '127.0.0.1', '::1'})
    except ValueError:
        return False

def listen_host():
    return os.environ.get('SANFLIX_HOST', '127.0.0.1')

def listen_port():
    return int(os.environ.get('SANFLIX_PORT', '5000'))

def lan_addresses():
    """Private IPv4 addresses of this computer, main network first (Wi-Fi, Ethernet, hotspot...)."""
    found = []
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as probe:
            probe.connect(('10.255.255.255', 1))  # Chooses a route; sends nothing.
            found.append(probe.getsockname()[0])
    except OSError:
        pass
    try:
        found.extend(socket.gethostbyname_ex(socket.gethostname())[2])
    except OSError:
        pass
    result = []
    for text in found:
        try:
            address = ipaddress.ip_address(text)
        except ValueError:
            continue
        if address.is_private and not address.is_loopback and not address.is_link_local and text not in result:
            result.append(text)
    return result

def network_urls():
    host, port = listen_host(), listen_port()
    if host in {'0.0.0.0', '::', ''}:
        return [f'http://{address}:{port}' for address in lan_addresses()]
    if host in {'127.0.0.1', 'localhost', '::1'}:
        return []
    return [f'http://{host}:{port}']

@app.before_request
def protect_requests():
    if session.get('viewer') or session.get('admin'):
        sid = session.get('sid')
        if not sid or sid in revoked_sessions():
            session.clear()
    if request.method not in {'GET', 'HEAD', 'OPTIONS'}:
        supplied = request.headers.get('X-CSRF-Token') or request.form.get('csrf_token', '')
        expected = session.get('csrf_token', '')
        if not expected or not secrets.compare_digest(str(supplied), expected):
            return jsonify(error='Your session expired. Reload this page and try again.'), 403
    if request.endpoint in {'static', 'login', 'admin_login', 'frontend_asset', 'switch_interface'} or request.endpoint in localgram.PUBLIC_ENDPOINTS:
        return None
    if session.get('viewer') or session.get('admin') or is_trusted_local_browser():
        return None
    if request.path in {'/', '/youtube', '/tv', '/hub'} or request.path.startswith('/player/'):
        return redirect('/login?next=' + request.path)
    return jsonify(error='Please sign in to view this library.'), 401

@app.after_request
def response_headers(response):
    response.headers['X-Content-Type-Options'] = 'nosniff'
    response.headers.setdefault('Referrer-Policy', 'same-origin')
    response.headers['X-Frame-Options'] = 'SAMEORIGIN'
    if request.endpoint not in {'static', 'frontend_asset'}:
        # Do not leak authenticated content through shared proxy caches.
        current = response.headers.get('Cache-Control', 'no-cache').replace('public', 'private')
        response.headers['Cache-Control'] = current if 'private' in current else 'private, ' + current
    return response

def check_login(password, expected_hash):
    key, now = client_ip(), time.monotonic()
    with _login_lock:
        for old in list(_login_failures):
            if now - _login_failures[old][1] > 300:
                del _login_failures[old]
        count, _ = _login_failures.get(key, (0, now))
        if count >= 10:
            abort(429, description='Too many attempts. Try again in five minutes.')
    valid = isinstance(password, str) and len(password) <= 1024 and check_password_hash(expected_hash, password)
    with _login_lock:
        if valid:
            _login_failures.pop(key, None)
        else:
            _login_failures[key] = (count + 1, now)
    return valid

@app.route('/login', methods=['GET', 'POST'])
def login():
    error = None
    if request.method == 'POST':
        if check_login(request.form.get('password', ''), app.config['VIEW_PASSWORD_HASH']):
            start_session()
            target = request.args.get('next', '/')
            return redirect(target if target.startswith('/') and not target.startswith('//') and '\\' not in target else '/')
        error = 'Incorrect password. Please try again.'
    return modern_ui.render_page('login', error=error), 401 if error else 200

@app.post('/api/admin/login')
def admin_login():
    start_session(admin=True)
    return jsonify(success=True)

@app.post('/logout')
def logout():
    if session.get('sid'):
        revoke_session(session['sid'])
    session.clear()
    return redirect('/login')

def _fill_catalog_addition_dates(items):
    for item in items:
        relative = item.get('file')
        if item.get('added_at') or not isinstance(relative, str) or not relative:
            continue
        try:
            stat = os.stat(contained_path(MEDIA_DIR, os.path.join(BASE_DIR, relative)))
        except (OSError, ValueError):
            continue
        item['added_at'] = estimated_added_at(stat)
        item.setdefault('mtime_ns', stat.st_mtime_ns)


def load_library():
    with _library_lock:
        raw = None
        try:
            stat = os.stat(DATABASE_FILE)
            stamp = (stat.st_mtime_ns, stat.st_size)
            if _library_cache['data'] is not None and stamp == _library_cache['mtime']:
                raw = _library_cache['data']
            else:
                raw = read_json(DATABASE_FILE)
                if not isinstance(raw, list) or any(not isinstance(x, dict) for x in raw):
                    raise ValueError('Catalog must be a list of media objects')
                _fill_catalog_addition_dates(raw)
                _library_cache.update(data=raw, mtime=stamp)
        except FileNotFoundError:
            raw = _library_cache['data'] or []
        except (OSError, ValueError):
            app.logger.exception('Could not read catalog; retaining the last good version')
            if _library_cache['data'] is None:
                abort(503, description='The catalog is unavailable. Run the media scanner.')
            raw = _library_cache['data']
        try:
            catalog_path = media_library_service.initialize(BASE_DIR, MEDIA_DIR)
            items = list(raw or []) + catalog_store.external_items(catalog_path)
            items = catalog_store.apply_overlays(catalog_path, items)
            libraries = {row['id']: row for row in catalog_store.list_libraries(catalog_path)}
            for item in items:
                library = libraries.get(item.get('library_id'), libraries.get('managed', {}))
                item['library_name'] = library.get('name', 'Managed media')
                item['library_writable'] = bool(library.get('writable'))
                item['library_read_only'] = not item['library_writable']
            _library_cache['etag'] = hashlib.sha256(json.dumps(items, sort_keys=True, ensure_ascii=False).encode()).hexdigest()
            return items
        except (OSError, ValueError, RuntimeError):
            app.logger.exception('Catalog management store is unavailable; serving the legacy catalog')
            return list(raw or [])

def find_item(item_id):
    item = next((x for x in load_library() if x.get('id') == item_id), None)
    if item is None:
        abort(404)
    return item

def media_path(relative_path):
    if not isinstance(relative_path, str) or not relative_path:
        abort(404)
    try:
        catalog_path = media_library_service.initialize(BASE_DIR, MEDIA_DIR)
        full = media_file_service.resolve_item(
            {'file': relative_path}, catalog_store.list_libraries(catalog_path), BASE_DIR, MEDIA_DIR)
    except PermissionError:
        abort(403)
    except (ValueError, FileNotFoundError, OSError):
        abort(404)
    return full

def is_catalogued(relative_path):
    wanted = str(relative_path).replace('\\', '/')
    return any(item.get('file') == wanted for item in load_library())

def gzip_response(response):
    response.vary.add('Accept-Encoding')
    if request.accept_encodings['gzip'] > 0 and response.status_code == 200 and len(response.get_data()) >= 500:
        response.set_data(gzip.compress(response.get_data(), compresslevel=6))
        response.headers['Content-Encoding'] = 'gzip'
    return response

@app.get('/')
def index():
    return modern_ui.render_page('index')

@app.get('/player/<media_id>')
def player(media_id):
    find_item(media_id)
    return_to = request.args.get('return_to', '/')
    parsed_return = urlsplit(return_to)
    if (not return_to.startswith('/') or return_to.startswith('//') or parsed_return.scheme or
            parsed_return.netloc or '\\' in return_to or any(ord(char) < 32 for char in return_to)):
        return_to = '/'
    return modern_ui.render_page('player', media_id=media_id, return_to=return_to)

@app.get('/api/network')
def api_network():
    # Only people already on this network need the address; remote/tunnel visitors do not.
    return jsonify(urls=network_urls() if is_local_request() else [])

YOUTUBE_KEY_FILE = os.path.join(BASE_DIR, 'youtube_key.txt')
YOUTUBE_ID = re.compile(r'[A-Za-z0-9_-]{11}')
_youtube_cache = {}

def youtube_api_key():
    value = os.environ.get('YOUTUBE_API_KEY', '').strip()
    if not value and os.path.isfile(YOUTUBE_KEY_FILE):
        with open(YOUTUBE_KEY_FILE, encoding='utf-8') as stream:
            value = stream.read().strip()
    return value

@app.get('/youtube')
def youtube_page():
    return modern_ui.render_page('youtube', search_enabled=True)


# The Hub plays files chosen on the visitor's own device and, only when the owner shares them, sends
# them peer to peer over WebRTC. The page may talk to this server only for small JSON metadata and
# signaling (connect-src 'self'); the server rejects anything else, and no external host is allowed.
HUB_CSP = ("default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' blob: data:; "
           "media-src 'self' blob:; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'")

@app.get('/hub')
def hub_page():
    response = app.make_response(modern_ui.render_page('hub'))
    response.headers['Content-Security-Policy'] = HUB_CSP + ("; font-src 'self'" if modern_ui.modern_enabled() else "")
    return response

@app.get('/tv')
def tv_home():
    return redirect('/youtube')


@app.get('/api/youtube/browse')
def youtube_browse():
    try:
        return jsonify(youtube_catalog.browse(
            mode=request.args.get('mode', 'videos'), query=request.args.get('q', ''),
            page=int(request.args.get('page', '1')), collection=request.args.get('id', '')))
    except ValueError as error:
        abort(400, description=str(error))
    except youtube_catalog.BrowseUnavailable as error:
        abort(503, description=str(error))

@app.get('/api/youtube/search')
def youtube_search():
    query = ' '.join(request.args.get('q', '').split())[:100]
    if not query:
        return jsonify(error='Type something to search.'), 400
    key = youtube_api_key()
    if not key:
        try:
            return jsonify(youtube_catalog.browse(query=query))
        except youtube_catalog.BrowseUnavailable as error:
            abort(503, description=str(error))
    cached = _youtube_cache.get(query.casefold())
    if cached and time.monotonic() - cached[0] < 600:
        return jsonify(results=cached[1])
    url = 'https://www.googleapis.com/youtube/v3/search?' + urlencode({
        'part': 'snippet', 'type': 'video', 'maxResults': 12, 'q': query, 'safeSearch': 'moderate',
        'videoEmbeddable': 'true', 'key': key})
    try:
        with urllib.request.urlopen(url, timeout=10) as response:
            data = json.load(response)
    except urllib.error.HTTPError as error:
        message = ('YouTube search is out of free quota for today. Paste a link, or try tomorrow.'
                   if error.code == 403 else 'YouTube search failed. Try again.')
        return jsonify(error=message), 502
    except (urllib.error.URLError, OSError, ValueError):
        return jsonify(error='Could not reach YouTube. Check the internet connection.'), 502
    results = []
    for item in data.get('items', []):
        video_id = item.get('id', {}).get('videoId', '')
        if not YOUTUBE_ID.fullmatch(video_id):
            continue
        snippet = item.get('snippet', {})
        thumbs = snippet.get('thumbnails', {})
        thumbnail = (thumbs.get('medium') or thumbs.get('default') or {}).get('url', '')
        results.append({'id': video_id, 'title': html_unescape(snippet.get('title', '')),
                        'channel': html_unescape(snippet.get('channelTitle', '')),
                        'thumbnail': thumbnail if thumbnail.startswith('https://i.ytimg.com/') else ''})
    if len(_youtube_cache) > 100:
        _youtube_cache.clear()
    _youtube_cache[query.casefold()] = (time.monotonic(), results)
    return jsonify(results=results)


def youtube_selection(video_id):
    try:
        quality = int(request.args.get('quality', '360'))
        youtube_stream.validate(video_id, quality)
    except ValueError:
        abort(400, description='Choose a valid video and quality.')
    try:
        return quality, youtube_stream.resolve(video_id, quality)
    except youtube_stream.StreamUnavailable as error:
        abort(503, description=str(error))


@app.get('/api/youtube/resolve/<video_id>')
def youtube_resolve(video_id):
    quality, media = youtube_selection(video_id)
    return jsonify(title=media['title'], duration=media['duration'], height=media['height'],
                   stream=f'/youtube-stream/{video_id}?quality={quality}')


_youtube_slots = threading.BoundedSemaphore(2)


@app.get('/youtube-stream/<video_id>')
def youtube_video(video_id):
    try:
        start = float(request.args.get('start', '0'))
        if not math.isfinite(start) or start < 0:
            raise ValueError()
    except ValueError:
        abort(400, description='Invalid seek position')
    _, media = youtube_selection(video_id)
    if start >= media['duration']:
        abort(416, description='Seek position is past the end of this lesson.')
    if not _youtube_slots.acquire(blocking=False):
        abort(503, description='Two lessons are already streaming. Stop one and retry.')
    try:
        process = subprocess.Popen(youtube_stream.command(media, start), stdout=subprocess.PIPE,
                                   stderr=subprocess.DEVNULL, bufsize=0)
    except (OSError, ValueError):
        _youtube_slots.release()
        abort(503, description='The TV stream could not start. Check FFmpeg on the server.')
    closed = False
    def close():
        nonlocal closed
        if closed:
            return
        closed = True
        process.stdout.close()
        if process.poll() is None:
            process.terminate()
            try:
                process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()
        _youtube_slots.release()
    def generate():
        try:
            while True:
                block = process.stdout.read(65536)
                if not block:
                    break
                yield block
        finally:
            close()
    response = Response(generate(), mimetype='video/mp4', headers={'Cache-Control': 'private, no-store'})
    response.call_on_close(close)
    return response

@app.get('/api/media')
def api_media():
    data = load_library()
    etag = _library_cache['etag'] or hashlib.sha256(b'[]').hexdigest()
    response = Response(status=304) if request.if_none_match.contains_weak(etag) else gzip_response(jsonify(data))
    response.set_etag(etag, weak=True)
    return response

@app.get('/api/media/<media_id>')
def api_media_item(media_id):
    return gzip_response(jsonify(find_item(media_id)))

def normalize_show(name):
    return ' '.join(str(name or '').lower().replace('-', ' ').replace('_', ' ').split())

@app.get('/api/series/<path:show_name>')
def api_series(show_name):
    seasons = {}
    for item in load_library():
        if item.get('category') == 'series' and normalize_show(item.get('show')) == normalize_show(show_name):
            seasons.setdefault(int(item.get('season') or 1), []).append(item)
    for episodes in seasons.values():
        episodes.sort(key=lambda x: int(x.get('episode') or 0))
    return gzip_response(jsonify(show=show_name, seasons={str(k): v for k, v in sorted(seasons.items())}))

@app.get('/download/<media_id>')
def download_media(media_id):
    path = media_path(find_item(media_id).get('file'))
    return send_file(path, as_attachment=True, download_name=os.path.basename(path))

def request_scan():
    global _scan_requested, _scan_running, _scan_error
    with _scan_lock:
        _scan_requested, _scan_error = True, None
        if _scan_running:
            return
        _scan_running = True
    def worker():
        global _scan_requested, _scan_running, _scan_error
        from scan_media import scan_media
        while True:
            with _scan_lock:
                if not _scan_requested:
                    _scan_running = False
                    return
                _scan_requested = False
            try:
                scan_media()
                with _scan_lock:
                    _scan_error = None
            except Exception:
                app.logger.exception('Media scan failed')
                with _scan_lock:
                    _scan_error = 'Media scan failed. Run scan_media.py to retry.'
    threading.Thread(target=worker, daemon=True, name='sanflix-scan').start()

@app.get('/api/admin/scan-status')
def scan_status():
    with _scan_lock:
        return jsonify(running=_scan_running, error=_scan_error)


def _require_admin():
    # Personal single-user deployments intentionally allow management without a password.
    return None


def _catalog_path():
    return media_library_service.initialize(BASE_DIR, MEDIA_DIR)


def _request_library_scan(library_id):
    path = _catalog_path()
    with _library_scan_lock:
        current = _library_scan_threads.get(library_id)
        if current and current.is_alive():
            return False
        def worker():
            try:
                media_library_service.scan_library(path, library_id, app.logger)
            except Exception:
                app.logger.exception('Media library scan failed for %s', library_id)
        thread = threading.Thread(target=worker, daemon=True, name='sanflix-library-scan-' + library_id)
        _library_scan_threads[library_id] = thread
        thread.start()
    return True


@app.route('/api/admin/libraries', methods=['GET', 'POST'])
def api_admin_libraries():
    _require_admin()
    path = _catalog_path()
    if request.method == 'GET':
        result = []
        for library in catalog_store.list_libraries(path):
            history = catalog_store.scan_history(path, library['id'], 1)
            library['scan'] = history[0] if history else None
            result.append(library)
        return jsonify(result)
    body = request.get_json(silent=True) or {}
    try:
        library = catalog_store.add_library(path, body.get('name'), body.get('path'),
                                            body.get('content_type', 'mixed'),
                                            body.get('writable', False), body.get('allow_symlinks', False))
    except (ValueError, OSError) as error:
        return jsonify(error=str(error)), 400
    return jsonify(library), 201


@app.patch('/api/admin/libraries/<library_id>')
def api_admin_library_update(library_id):
    _require_admin()
    body = request.get_json(silent=True) or {}
    try:
        library = catalog_store.update_library(_catalog_path(), library_id, body)
    except ValueError as error:
        return jsonify(error=str(error)), 400
    return (jsonify(library), 200) if library else (jsonify(error='Library was not found.'), 404)


@app.delete('/api/admin/libraries/<library_id>')
def api_admin_library_delete(library_id):
    _require_admin()
    try:
        removed = catalog_store.remove_library(_catalog_path(), library_id)
    except ValueError as error:
        return jsonify(error=str(error)), 400
    return (jsonify(success=True), 200) if removed else (jsonify(error='Library was not found.'), 404)


@app.post('/api/admin/libraries/<library_id>/scan')
def api_admin_library_scan(library_id):
    _require_admin()
    library = catalog_store.get_library(_catalog_path(), library_id)
    if not library:
        return jsonify(error='Library was not found.'), 404
    if not library['enabled']:
        return jsonify(error='Enable this library before scanning it.'), 409
    started = _request_library_scan(library_id)
    return jsonify(success=True, running=True, already_running=not started), 202


@app.get('/api/admin/libraries/<library_id>/scans')
def api_admin_library_scans(library_id):
    _require_admin()
    library = catalog_store.get_library(_catalog_path(), library_id)
    if not library:
        return jsonify(error='Library was not found.'), 404
    history = catalog_store.scan_history(_catalog_path(), library_id, request.args.get('limit', 20))
    return jsonify(history=history, running=bool(history and history[0]['status'] == 'running'))


@app.route('/api/admin/tag-categories', methods=['GET', 'POST'])
def api_admin_tag_categories():
    _require_admin()
    path = _catalog_path()
    if request.method == 'GET':
        return jsonify(catalog_store.list_tag_categories(path))
    body = request.get_json(silent=True) or {}
    try:
        category = catalog_store.save_tag_category(path, body.get('name'))
    except ValueError as error:
        return jsonify(error=str(error)), 400
    return jsonify(name=category), 201


@app.patch('/api/admin/tag-categories/<category>')
def api_admin_tag_category_update(category):
    _require_admin()
    body = request.get_json(silent=True) or {}
    try:
        result = catalog_store.save_tag_category(_catalog_path(), body.get('name'), category)
    except ValueError as error:
        return jsonify(error=str(error)), 400
    return jsonify(name=result)


@app.route('/api/admin/tags', methods=['GET', 'POST'])
def api_admin_tags():
    _require_admin()
    path = _catalog_path()
    try:
        if request.method == 'GET':
            return api_tags()
        tag = catalog_store.save_tag(path, request.get_json(silent=True) or {})
    except ValueError as error:
        return jsonify(error=str(error)), 400
    return jsonify(tag), 201


@app.patch('/api/admin/tags/<tag_id>')
def api_admin_tag_update(tag_id):
    _require_admin()
    try:
        tag = catalog_store.save_tag(_catalog_path(), request.get_json(silent=True) or {}, tag_id)
    except ValueError as error:
        return jsonify(error=str(error)), 400
    return jsonify(tag)


@app.delete('/api/admin/tags/<tag_id>')
def api_admin_tag_delete(tag_id):
    _require_admin()
    try:
        deleted = catalog_store.delete_tag(_catalog_path(), tag_id, request.args.get('scope', 'video'))
    except ValueError as error:
        return jsonify(error=str(error)), 400
    return (jsonify(success=True), 200) if deleted else (jsonify(error='Tag was not found.'), 404)


@app.post('/api/admin/tags/assign')
def api_admin_tag_assign():
    _require_admin()
    body = request.get_json(silent=True) or {}
    item_ids = body.get('item_ids') or ([body.get('item_id')] if body.get('item_id') else [])
    known = {item['id']: item for item in load_library()}
    if any(item_id not in known for item_id in item_ids):
        return jsonify(error='One or more media items were not found.'), 404
    try:
        scopes = {'photo' if is_photo_item(known[item_id]) else 'video' for item_id in item_ids}
        if len(scopes) > 1:
            raise ValueError('Select photos or videos from a single media type to assign tags.')
        catalog_store.assign_tags(_catalog_path(), item_ids, body.get('tag_ids', []), body.get('mode', 'replace'),
                                  scope=next(iter(scopes), 'video'))
    except ValueError as error:
        return jsonify(error=str(error)), 400
    return jsonify(success=True)


@app.route('/api/channels', methods=['GET'])
def api_channels():
    path = _catalog_path()
    return jsonify(catalog_store.list_channels(path, visible_only=True))


@app.get('/api/tags')
def api_tags():
    scope = request.args.get('scope', 'video')
    if scope == 'photo':
        load_library()  # Migrate assignments from catalogs that used shared tags.
    try:
        return jsonify(catalog_store.list_tags(_catalog_path(), scope))
    except ValueError as error:
        return jsonify(error=str(error)), 400


@app.route('/api/admin/channels', methods=['GET', 'POST'])
def api_admin_channels():
    _require_admin()
    path = _catalog_path()
    if request.method == 'GET':
        return jsonify(catalog_store.list_channels(path))
    body = request.get_json(silent=True) or {}
    try:
        item_ids = _channel_item_ids(body['item_ids']) if 'item_ids' in body else None
        channel = catalog_store.save_channel(path, body, item_ids=item_ids)
    except ValueError as error:
        return jsonify(error=str(error)), 400
    return jsonify(channel), 201


@app.patch('/api/admin/channels/<channel_id>')
def api_admin_channel_update(channel_id):
    _require_admin()
    try:
        channel = catalog_store.save_channel(_catalog_path(), request.get_json(silent=True) or {}, channel_id)
    except ValueError as error:
        return jsonify(error=str(error)), 400
    return jsonify(channel)


@app.delete('/api/admin/channels/<channel_id>')
def api_admin_channel_delete(channel_id):
    _require_admin()
    return (jsonify(success=True), 200) if catalog_store.delete_channel(_catalog_path(), channel_id) else (jsonify(error='Channel was not found.'), 404)


def _channel_item_ids(values):
    if not isinstance(values, list) or any(not isinstance(value, str) or not value for value in values):
        raise ValueError('Provide a list of media IDs.')
    if values:
        known = {item['id'] for item in load_library()}
        if not set(values).issubset(known):
            abort(404, description='One or more media items were not found.')
    return values


@app.route('/api/admin/channels/<channel_id>/items', methods=['PUT', 'PATCH'])
def api_admin_channel_items(channel_id):
    _require_admin()
    body = request.get_json(silent=True) or {}
    mode = body.get('mode') if request.method == 'PATCH' else 'replace'
    if request.method == 'PATCH' and mode not in ('add', 'remove'):
        return jsonify(error='Choose add or remove to change channel membership.'), 400
    try:
        item_ids = _channel_item_ids(body.get('item_ids', []))
        updated = catalog_store.set_channel_items(_catalog_path(), channel_id, item_ids, mode)
    except ValueError as error:
        return jsonify(error=str(error)), 400
    if updated is False:
        return jsonify(error='Channel was not found.'), 404
    return jsonify(success=True, items=updated) if request.method == 'PATCH' else jsonify(success=True)


def _item_library_and_relative(item):
    path = _catalog_path()
    library_id = item.get('library_id') or 'managed'
    library = catalog_store.get_library(path, library_id)
    if not library:
        abort(404)
    if item.get('file', '').startswith('@'):
        relative = item.get('relative_path') or item['file'].split('/', 1)[1]
    else:
        relative = os.path.relpath(media_path(item.get('file')), library['root']).replace('\\', '/')
    return path, library, relative


@app.patch('/api/admin/media/<media_id>')
def api_admin_media_update(media_id):
    _require_admin()
    item = find_item(media_id)
    body = request.get_json(silent=True) or {}
    display_title = body.get('display_title')
    if display_title is not None:
        display_title = str(display_title).strip()
        if not display_title or len(display_title) > 200:
            return jsonify(error='Display title must be between 1 and 200 characters.'), 400
    metadata = body.get('metadata', {})
    if not isinstance(metadata, dict):
        return jsonify(error='Metadata must be an object.'), 400
    if len(json.dumps(metadata, ensure_ascii=False)) > 20000:
        return jsonify(error='Metadata is too large.'), 413
    allowed = set(metadata_service.PORTABLE_FIELDS) - {'display_title'}
    metadata = {str(key): value for key, value in metadata.items() if key in allowed}
    try:
        catalog_store.save_metadata(_catalog_path(), media_id, display_title, metadata)
    except ValueError as error:
        return jsonify(error=str(error)), 400
    return jsonify(find_item(media_id))


@app.route('/api/admin/media/<media_id>/metadata/preview', methods=['GET', 'POST'])
def api_admin_metadata_preview(media_id):
    _require_admin()
    item = find_item(media_id)
    path = media_path(item.get('file'))
    stored = catalog_store.get_metadata(_catalog_path(), media_id)
    result = metadata_service.preview(item, path, stored.get('metadata'))
    proposed = request.get_json(silent=True) or {} if request.method == 'POST' else {}
    if isinstance(proposed, dict):
        changes = []
        if 'display_title' in proposed:
            before = stored.get('display_title') or item.get('display_title') or item.get('title')
            if before != proposed['display_title']:
                changes.append({'field': 'display_title', 'from': before, 'to': proposed['display_title']})
        for key, value in proposed.items():
            if key not in metadata_service.PORTABLE_FIELDS or key == 'display_title':
                continue
            before = stored.get('metadata', {}).get(key)
            if before != value:
                changes.append({'field': key, 'from': before, 'to': value})
        result['proposed_changes'] = changes
    result['embedded_write_supported'] = metadata_service.embedded_write_supported(path)
    result['portable_sidecar'] = True
    return jsonify(result)


@app.post('/api/admin/media/<media_id>/metadata/import')
def api_admin_metadata_import(media_id):
    _require_admin()
    item = find_item(media_id)
    path = media_path(item.get('file'))
    body = request.get_json(silent=True) or {}
    try:
        metadata = metadata_service.metadata_for_import(
            item, path, body.get('source', 'resolved'), stored.get('metadata'))
    except ValueError as error:
        return jsonify(error=str(error)), 400
    result = catalog_store.save_metadata(_catalog_path(), media_id, metadata=metadata)
    return jsonify(success=True, imported=result['metadata'])


@app.post('/api/admin/media/<media_id>/metadata/export')
def api_admin_metadata_export(media_id):
    _require_admin()
    item = find_item(media_id)
    path, library, _ = _item_library_and_relative(item)
    if not library['writable']:
        return jsonify(error='This library is read-only. Metadata export is disabled.'), 403
    metadata = dict(item.get('metadata') or {})
    metadata.setdefault('title', item.get('display_title') or item.get('title'))
    metadata['tags'] = [tag['name'] for tag in item.get('tags', [])]
    body = request.get_json(silent=True) or {}
    try:
        written = metadata_service.export_metadata(media_path(item.get('file')), metadata,
                                                    body.get('format', 'json'), media_id)
    except (OSError, ValueError) as error:
        app.logger.warning('Metadata export failed for %s: %s', media_id, error)
        return jsonify(error='Metadata could not be written. Check the library mount permissions.'), 409
    return jsonify(success=True, format=body.get('format', 'json'), filename=os.path.basename(written))


@app.post('/api/admin/media/<media_id>/metadata/apply')
def api_admin_metadata_apply(media_id):
    _require_admin()
    item = find_item(media_id)
    _, library, _ = _item_library_and_relative(item)
    if not library['writable']:
        return jsonify(error='This library is read-only. Metadata editing is disabled.'), 403
    body = request.get_json(silent=True) or {}
    if body.get('confirmed') is not True:
        return jsonify(error='Confirm the metadata preview before writing changes.'), 400
    metadata = body.get('metadata') if isinstance(body.get('metadata'), dict) else item.get('metadata', {})
    media = media_path(item.get('file'))
    try:
        if body.get('target', 'embedded') == 'sidecar' or not metadata_service.embedded_write_supported(media):
            written = metadata_service.export_metadata(media, metadata, 'json', media_id)
            mode = 'sidecar'
        else:
            try:
                result = metadata_service.write_embedded(media, metadata)
                written, mode = result['path'], result['mode']
            except (OSError, RuntimeError, ValueError) as error:
                app.logger.warning('Embedded metadata write failed for %s; exporting sidecar: %s', media_id, error)
                written = metadata_service.export_metadata(media, metadata, 'json', media_id)
                mode = 'sidecar-fallback'
    except (OSError, RuntimeError, ValueError):
        app.logger.exception('Metadata apply failed for %s', media_id)
        return jsonify(error='Metadata could not be written. Check the media mount and server log.'), 409
    catalog_store.save_metadata(_catalog_path(), media_id, metadata=metadata)
    return jsonify(success=True, mode=mode, filename=os.path.basename(written))


def _rewrite_managed_catalog(old_id, changes):
    data = read_json(DATABASE_FILE)
    changed = []
    for item in data:
        if item.get('id') not in changes:
            continue
        before = item['id']
        item.update(changes[before])
        changed.append((before, item['id']))
    atomic_json(DATABASE_FILE, data)
    path = _catalog_path()
    for before, after in changed:
        catalog_store.replace_item_id(path, before, after)


@app.post('/api/admin/media/<media_id>/rename')
def api_admin_media_rename(media_id):
    _require_admin()
    item = find_item(media_id)
    path, library, relative = _item_library_and_relative(item)
    if not library['writable']:
        return jsonify(error='This library is read-only. You can still change its display title.'), 403
    body = request.get_json(silent=True) or {}
    try:
        old_relative, new_relative = media_file_service.rename_in_library(library, relative, body.get('filename'))
        if library['managed']:
            new_file = os.path.relpath(os.path.join(library['root'], *new_relative.split('/')), BASE_DIR).replace('\\', '/')
            new_id = catalog_media_id(new_file)
            _rewrite_managed_catalog(media_id, {media_id: {'id': new_id, 'file': new_file, 'filename': os.path.basename(new_file)}})
            return jsonify(find_item(new_id))
        catalog_store.rename_catalog_item(path, media_id, library['id'], old_relative, new_relative)
        return jsonify(find_item(media_id))
    except FileExistsError as error:
        return jsonify(error=str(error)), 409
    except (ValueError, FileNotFoundError, OSError) as error:
        return jsonify(error=str(error) or 'The file could not be renamed.'), 400


@app.post('/api/admin/media/<media_id>/move')
def api_admin_media_move(media_id):
    _require_admin()
    item = find_item(media_id)
    catalog_path, library, old_relative = _item_library_and_relative(item)
    if not library['writable']:
        return jsonify(error='This library is read-only.'), 403
    body = request.get_json(silent=True) or {}
    folder = str(body.get('directory') or '').strip().strip('/')
    try:
        destination_dir = media_file_service.resolve_in_library(library, folder, must_exist=False) if folder else library['root']
        os.makedirs(destination_dir, exist_ok=True)
        new_relative = (PurePosixPath(folder) / Path(old_relative).name).as_posix() if folder else Path(old_relative).name
        destination = media_file_service.resolve_in_library(library, new_relative, must_exist=False)
        if os.path.exists(destination):
            raise FileExistsError('A file with that name already exists in the destination folder.')
        os.rename(media_file_service.resolve_in_library(library, old_relative), destination)
        if library['managed']:
            new_file = os.path.relpath(destination, BASE_DIR).replace('\\', '/')
            new_id = catalog_media_id(new_file)
            _rewrite_managed_catalog(media_id, {media_id: {'id': new_id, 'file': new_file, 'filename': os.path.basename(new_file)}})
            return jsonify(find_item(new_id))
        catalog_store.rename_catalog_item(catalog_path, media_id, library['id'], old_relative, new_relative)
        return jsonify(find_item(media_id))
    except FileExistsError as error:
        return jsonify(error=str(error)), 409
    except (ValueError, FileNotFoundError, OSError) as error:
        return jsonify(error=str(error) or 'The photo could not be moved.'), 400


@app.post('/api/admin/libraries/<library_id>/create-directory')
def api_admin_library_create_directory(library_id):
    _require_admin()
    library = catalog_store.get_library(_catalog_path(), library_id)
    if not library:
        return jsonify(error='Library was not found.'), 404
    if not library['writable']:
        return jsonify(error='This library is read-only.'), 403
    body = request.get_json(silent=True) or {}
    parent = str(body.get('parent') or '').strip().strip('/')
    name = str(body.get('name') or '').strip()
    if not name or name in {'.', '..'} or '/' in name or '\\' in name:
        return jsonify(error='Enter a folder name without path separators.'), 400
    relative = (PurePosixPath(parent) / name).as_posix() if parent else name
    try:
        target = media_file_service.resolve_in_library(library, relative, must_exist=False)
        os.mkdir(target)
        return jsonify(success=True, path=relative), 201
    except FileExistsError:
        return jsonify(error='That folder already exists.'), 409
    except (ValueError, OSError) as error:
        return jsonify(error=str(error)), 400


@app.post('/api/admin/libraries/<library_id>/rename-directory')
def api_admin_library_rename_directory(library_id):
    _require_admin()
    path = _catalog_path()
    library = catalog_store.get_library(path, library_id)
    if not library:
        return jsonify(error='Library was not found.'), 404
    if not library['writable']:
        return jsonify(error='This library is read-only.'), 403
    body = request.get_json(silent=True) or {}
    try:
        old_relative, new_relative = media_file_service.rename_directory_in_library(library, body.get('path'), body.get('name'))
        if library['managed']:
            old_base = os.path.relpath(os.path.join(library['root'], *old_relative.split('/')), BASE_DIR).replace('\\', '/')
            new_base = os.path.relpath(os.path.join(library['root'], *new_relative.split('/')), BASE_DIR).replace('\\', '/')
            raw = read_json(DATABASE_FILE)
            changes = {}
            for item in raw:
                file_path = item.get('file', '')
                if file_path == old_base or file_path.startswith(old_base + '/'):
                    suffix = file_path[len(old_base):]
                    new_file = new_base + suffix
                    new_id = catalog_media_id(new_file)
                    changes[item['id']] = {'id': new_id, 'file': new_file, 'filename': os.path.basename(new_file)}
            _rewrite_managed_catalog(None, changes)
        else:
            catalog_store.rename_catalog_prefix(path, library_id, old_relative, new_relative)
        return jsonify(success=True, path=new_relative)
    except FileExistsError as error:
        return jsonify(error=str(error)), 409
    except (ValueError, FileNotFoundError, OSError) as error:
        return jsonify(error=str(error) or 'The directory could not be renamed.'), 400

@app.post('/api/admin/upload')
def admin_upload():
    upload = request.files.get('file')
    if upload is None or not upload.filename:
        return jsonify(error='Choose a media file.'), 400
    filename = secure_filename(upload.filename)
    extension = Path(filename).suffix.lower()
    if not filename or extension not in MEDIA_EXTENSIONS:
        return jsonify(error='This file type is not supported.'), 400
    category = request.form.get('category', 'movies')
    if category not in {'movies', 'series', 'music'}:
        return jsonify(error='Choose a valid category.'), 400
    if extension in AUDIO_EXTENSIONS and category != 'music':
        return jsonify(error='Choose Music for audio files.'), 400
    folder = Path(contained_path(MEDIA_DIR, category))
    if category == 'series':
        show = secure_filename(request.form.get('show', '').strip())
        if not show:
            return jsonify(error='Enter a show name for this episode.'), 400
        folder = Path(contained_path(MEDIA_DIR, category, show))
    folder.mkdir(parents=True, exist_ok=True)
    destination = Path(contained_path(MEDIA_DIR, folder / filename))
    incoming = Path(contained_path(MEDIA_DIR, '.uploads'))
    incoming.mkdir(exist_ok=True)
    fd, temporary = tempfile.mkstemp(suffix=extension, dir=incoming)
    try:
        with os.fdopen(fd, 'wb') as stream:
            upload.save(stream)
        try:
            video, audio = hls_manager.probe(temporary)
        except FileNotFoundError:
            return jsonify(error='FFprobe is unavailable. Install FFmpeg before uploading.'), 503
        except (ValueError, subprocess.TimeoutExpired):
            return jsonify(error='The uploaded file is not readable media.'), 400
        if extension not in AUDIO_EXTENSIONS and not video:
            return jsonify(error='The uploaded video has no video stream.'), 400
        if extension in AUDIO_EXTENSIONS and not audio:
            return jsonify(error='The uploaded audio has no audio stream.'), 400
        # Atomic publication on the same volume; an existing destination is never replaced.
        try:
            os.link(temporary, destination)
        except FileExistsError:
            return jsonify(error='A file with this name already exists. Rename your upload.'), 409
        relative = os.path.relpath(destination, BASE_DIR).replace('\\', '/')
        request_scan()
        return jsonify(success=True, id=catalog_media_id(relative), message='Upload saved. Updating the library.'), 202
    finally:
        Path(temporary).unlink(missing_ok=True)

@app.get('/thumbnails/<path:filename>')
def serve_thumbnail(filename):
    return send_from_directory(THUMBNAILS_DIR, filename, max_age=86400)

def get_file_codecs(filepath):
    stamp = fingerprint(filepath)
    cached = _codec_cache.get(filepath)
    if cached and cached[0] == stamp:
        return cached[1]
    try:
        video, audios = hls_manager.probe_tracks(filepath)
    except (OSError, ValueError, subprocess.TimeoutExpired):
        abort(503, description='Cannot inspect this file. Check FFmpeg and FFprobe.')
    audio = audios[0] if audios else None
    tracks = []
    languages = {'tam': 'Tamil', 'ta': 'Tamil', 'eng': 'English', 'en': 'English',
                 'hin': 'Hindi', 'hi': 'Hindi', 'tel': 'Telugu', 'te': 'Telugu',
                 'mal': 'Malayalam', 'ml': 'Malayalam', 'kan': 'Kannada', 'kn': 'Kannada',
                 'ben': 'Bengali', 'bn': 'Bengali', 'mar': 'Marathi', 'mr': 'Marathi',
                 'jpn': 'Japanese', 'ja': 'Japanese', 'kor': 'Korean', 'ko': 'Korean',
                 'fra': 'French', 'fre': 'French', 'fr': 'French', 'spa': 'Spanish', 'es': 'Spanish',
                 'deu': 'German', 'ger': 'German', 'de': 'German', 'zho': 'Chinese',
                 'chi': 'Chinese', 'zh': 'Chinese', 'ara': 'Arabic', 'ar': 'Arabic'}
    for number, track in enumerate(audios, 1):
        tags = {k.lower(): v for k, v in track.get('tags', {}).items()}
        language = str(tags.get('language', 'und')).lower()
        name = languages.get(language, f'Audio {number}' if language in {'und', ''} else language.upper())
        title = str(tags.get('title', '')).strip()
        label = name + (f' · {title}' if title and title.casefold() != name.casefold() else '')
        tracks.append({'index': track['index'], 'language': language, 'title': title,
                       'label': label, 'codec': track.get('codec_name'),
                       'channels': track.get('channels'),
                       'default': bool(track.get('disposition', {}).get('default'))})
    info = {'video': video.get('codec_name') if video else None,
            'upscale_dimensions': hls_manager.upscale_dimensions(video),
            'audio': audio.get('codec_name') if audio else None,
            'video_index': video['index'] if video else None,
            'audio_index': audio['index'] if audio else None,
            'default_audio_index': next((t['index'] for t in tracks if t['default']),
                                        audio['index'] if audio else None),
            'audio_tracks': tracks,
            'container': Path(filepath).suffix.lower()}
    _codec_cache[filepath] = (stamp, info)
    return info

def get_stream_strategy(filepath):
    info = get_file_codecs(filepath)
    video, audio, ext = info['video'], info['audio'], info['container']
    # Browser audioTracks support varies. Select exactly one track on the server
    # for multi-audio sources, including otherwise directly playable MP4/WebM.
    if len(info['audio_tracks']) > 1:
        return 'remux' if video in {None, 'h264', 'avc'} else 'transcode'
    if video is None:
        return 'direct' if ext in AUDIO_EXTENSIONS else 'remux'
    if ext == '.webm' and video in {'vp8', 'vp9', 'av1'} and audio in {None, 'opus', 'vorbis'}:
        return 'direct'
    if ext == '.mp4' and video in {'h264', 'avc', 'av1'} and audio in {None, 'aac', 'mp3'}:
        return 'direct'
    return 'remux' if video in {'h264', 'avc'} else 'transcode'

def hls_playlist_exists(media_id):
    return hls_manager.playlist_ready(HLS_DIR, media_id, media_path(find_item(media_id).get('file')))


def selected_audio(info):
    value = request.args.get('audio')
    if value is None:
        return info['default_audio_index']
    try:
        index = int(value)
    except ValueError:
        abort(400, description='Invalid audio track')
    if not any(track['index'] == index for track in info['audio_tracks']):
        abort(400, description='This audio track is not available in the file')
    return index


def audio_variant(info):
    selected = selected_audio(info)
    return selected if selected != info['audio_index'] else None

@app.get('/api/stream-info/<media_id>')
def stream_info(media_id):
    path = media_path(find_item(media_id).get('file'))
    strategy, info = get_stream_strategy(path), get_file_codecs(path)
    index = selected_audio(info)
    variant = audio_variant(info)
    audio = next((t for t in info['audio_tracks'] if t['index'] == index), {})
    ready, local = hls_manager.playlist_ready(HLS_DIR, media_id, path, variant), is_local_request()
    dimensions = info.get('upscale_dimensions')
    upscale = None
    if dimensions:
        upscale = {'width': dimensions[0], 'height': dimensions[1], 'playlist': None}
        if hls_manager.playlist_ready(HLS_DIR, media_id, path, variant, upscale=True):
            upscale['playlist'] = hls_manager.playlist_url(media_id, variant, upscale=True)
    return jsonify(strategy=strategy, video_codec=info['video'], audio_codec=audio.get('codec'),
                   audio_tracks=info['audio_tracks'], selected_audio_index=index,
                   container=info['container'], seekable=strategy == 'direct', hls_supported=True,
                   hls_ready=ready, is_local=local,
                   use_hls_auto=ready and (not local or strategy != 'direct'),
                   live_max_height=LIVE_MAX_HEIGHT,
                   upscale_1080=upscale,
                   hls_playlist=hls_manager.playlist_url(media_id, variant) if ready else None)

@app.get('/stream/<path:filepath>')
def stream_video(filepath):
    path = media_path(filepath)
    if not is_catalogued(filepath):
        abort(404)
    if Path(path).suffix.lower() in IMAGE_EXTENSIONS:
        if request.args.get('format') == 'display' and Path(path).suffix.lower() in {'.tif', '.tiff', '.heic'}:
            display = render_photo_jpeg(path, THUMBNAILS_DIR, thumbnail=False)
            if display:
                return send_file(display, mimetype='image/jpeg', conditional=True)
        return send_file(path, conditional=True, mimetype=mimetypes.guess_type(path)[0] or 'application/octet-stream')
    selected_audio(get_file_codecs(path))
    strategy = get_stream_strategy(path)
    if request.args.get('force_transcode') == '1':
        strategy = 'transcode'
    if strategy == 'direct':
        return direct_stream(path)
    return remux_stream(path) if strategy == 'remux' else transcode_stream(path)


@app.get('/preview/<media_id>')
def preview_video(media_id):
    item = find_item(media_id)
    path = media_path(item.get('file'))
    if Path(path).suffix.lower() not in VIDEO_EXTENSIONS:
        abort(404)
    try:
        clip = media_preview.video_preview(path, item.get('duration_seconds'))
    except subprocess.CalledProcessError:
        abort(404)
    except (OSError, ValueError, subprocess.TimeoutExpired):
        abort(503)
    return send_file(BytesIO(clip), mimetype='video/mp4', conditional=True)

def direct_stream(full_path):
    # Werkzeug implements conditional, suffix, open-ended and invalid ranges.
    return send_file(full_path, conditional=True, mimetype=mimetypes.guess_type(full_path)[0] or 'video/mp4')

_live_stream_slots = threading.BoundedSemaphore(2)

def _ffmpeg_stream(path, transcode):
    try:
        start = float(request.args.get('start', '0'))
        if not math.isfinite(start) or start < 0:
            raise ValueError()
    except ValueError:
        abort(400, description='Invalid seek position')
    info = get_file_codecs(path)
    audio_index = selected_audio(info)
    command = ['ffmpeg', '-nostdin', '-v', 'error', '-ss', str(start), '-i', path]
    if info['video']:
        command += ['-map', f'0:{info["video_index"]}']
        command += (['-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency',
                     '-crf', '23', '-pix_fmt', 'yuv420p', '-vf', LIVE_VIDEO_FILTER,
                     '-fps_mode', 'passthrough',
                     '-force_key_frames', 'expr:gte(t,n_forced*2)'] if transcode else ['-c:v', 'copy'])
    else:
        command += ['-vn']
    if info['audio']:
        command += ['-map', f'0:{audio_index}', '-c:a', 'aac', '-b:a', '192k', '-ac', '2']
    # empty_moov cannot describe seek pre-roll / AAC encoder delay: it stretches
    # the first audio sample (almost a second on some files). Wait for the first
    # fragment so the muxer can write edit lists using both tracks' timestamps.
    # Keep the common source clock; resetting audio and video separately loses
    # intentional track offsets. Cap fragments even on long-GOP copied video.
    command += ['-sn', '-movflags', 'frag_keyframe+delay_moov+default_base_moof',
                '-use_editlist', '1', '-frag_duration', '1000000', '-f', 'mp4', '-']
    if not _live_stream_slots.acquire(blocking=False):
        abort(503, description='Other videos are converting. Try HLS playback or retry shortly.')
    try:
        process = subprocess.Popen(command, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, bufsize=0)
    except OSError:
        _live_stream_slots.release()
        abort(503, description='FFmpeg is unavailable.')
    closed = False
    def close():
        nonlocal closed
        if closed:
            return
        closed = True
        process.stdout.close()
        if process.poll() is None:
            process.terminate()
            try:
                process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()
        _live_stream_slots.release()
    def generate():
        try:
            while True:
                data = process.stdout.read(65536)
                if not data:
                    break
                yield data
        finally:
            close()
    response = Response(generate(), mimetype='video/mp4', headers={
        'Cache-Control': 'private, no-store', 'X-Stream-Strategy': 'transcode' if transcode else 'remux'})
    response.call_on_close(close)
    return response

def remux_stream(full_path):
    return _ffmpeg_stream(full_path, False)

def transcode_stream(full_path):
    return _ffmpeg_stream(full_path, True)

def get_hls_dir(media_id):
    try:
        return str(hls_manager.cache_dir(HLS_DIR, media_id))
    except ValueError:
        abort(404)

def cleanup_old_hls():
    """Completed generations persist; no destructive age-based startup cleanup."""
    os.makedirs(HLS_DIR, exist_ok=True)

def start_hls_transcode(media_id, full_path, force_transcode=False, force=False, audio_index=None, *, upscale=False):
    job_key = (media_id, audio_index, upscale)
    with _hls_lock:
        pending = _hls_jobs.get(job_key)
        if pending and not pending.done():
            return False
        for key in list(_hls_jobs):
            if _hls_jobs[key].done():
                del _hls_jobs[key]
        if len(_hls_jobs) >= app.config['HLS_MAX_PENDING']:
            abort(429, description='The conversion queue is full. Try again shortly.')
        def worker():
            try:
                hls_manager.convert(HLS_DIR, media_id, full_path, force=force,
                                    force_transcode=force_transcode, audio_index=audio_index, upscale=upscale)
            except Exception:
                app.logger.exception('HLS conversion failed for %s', media_id)
        _hls_jobs[job_key] = _hls_executor.submit(worker)
        return True

@app.get('/api/hls/all-status')
def hls_all_status():
    items = []
    for item in load_library():
        try:
            ready = hls_manager.playlist_ready(HLS_DIR, item['id'], media_path(item.get('file')))
        except (HTTPException, ValueError):
            ready = False
        items.append({'id': item['id'], 'title': item.get('title', ''), 'hls_ready': ready})
    return jsonify(total=len(items), ready=sum(i['hls_ready'] for i in items), items=items)

def _hls_selection(media_id):
    path = media_path(find_item(media_id).get('file'))
    info = get_file_codecs(path)
    requested = request.args.get('upscale')
    if requested not in (None, '1080'):
        abort(400, description='Choose 1080p upscaling.')
    upscale = requested is not None
    if upscale and not info.get('upscale_dimensions'):
        abort(400, description='This video is not eligible for 1080p upscaling.')
    return path, audio_variant(info), upscale


@app.post('/api/hls/start/<media_id>')
def hls_start(media_id):
    path, variant, upscale = _hls_selection(media_id)
    force = request.args.get('force') == '1'
    if not force and hls_manager.playlist_ready(HLS_DIR, media_id, path, variant, upscale=upscale):
        return jsonify(status='ready', playlist=hls_manager.playlist_url(media_id, variant, upscale=upscale))
    status = hls_manager.job_status(HLS_DIR, media_id, path, variant, upscale=upscale)
    if status['status'] in {'queued', 'processing'}:
        return jsonify(status)
    start_hls_transcode(media_id, path, force=force, audio_index=variant, upscale=upscale)
    return jsonify(status='queued'), 202

@app.get('/api/hls/status/<media_id>')
def hls_status(media_id):
    path, variant, upscale = _hls_selection(media_id)
    with _hls_lock:
        future = _hls_jobs.get((media_id, variant, upscale))
        in_queue = future is not None and not future.done()
    status = hls_manager.job_status(HLS_DIR, media_id, path, variant, upscale=upscale)
    if in_queue and status['status'] not in {'processing', 'queued'}:
        status = {'status': 'queued'}
    return jsonify(status)

@app.get('/hls/<media_id>/<path:filename>')
def serve_hls_file(media_id, filename):
    find_item(media_id)
    folder = get_hls_dir(media_id)
    try:
        path = contained_path(folder, filename)
    except ValueError:
        abort(403)
    is_playlist = re.fullmatch(rf'(?:{hls_manager.UPSCALE_VARIANT}/)?(?:audio-[0-9]+/)?playlist\.m3u8', filename)
    if not is_playlist and not filename.endswith('.ts'):
        abort(404)
    if not os.path.isfile(path):
        abort(404)
    response = send_file(path, mimetype='application/vnd.apple.mpegurl' if filename.endswith('.m3u8') else 'video/mp2t')
    response.headers['Cache-Control'] = 'private, no-cache' if filename.endswith('.m3u8') else 'private, max-age=3600'
    return response

@app.errorhandler(HTTPException)
def http_error(error):
    response = error.get_response()
    response.data = app.json.dumps({'error': error.description})
    response.content_type = 'application/json'
    return response

@app.errorhandler(Exception)
def server_error(error):
    app.logger.exception('Unexpected request failure')
    return jsonify(error='An unexpected server error occurred. Check the server log.'), 500

def share_item(media_id):
    return next((x for x in load_library() if x.get('id') == media_id), None)

def share_playback(item):
    path = media_path(item.get('file'))
    info = get_file_codecs(path)
    selected = info['default_audio_index']
    variant = selected if selected != info['audio_index'] else None
    ready = hls_manager.playlist_ready(HLS_DIR, item['id'], path, variant)
    playlist = (f'audio-{variant}/' if variant is not None else '') + 'playlist.m3u8'
    return {'strategy': get_stream_strategy(path), 'hls_playlist': playlist if ready else None}

def share_thumbnail_name(item):
    name = item.get('backdrop') or item.get('thumbnail') or item.get('poster')
    return name if isinstance(name, str) and localgram.THUMBNAIL_PATTERN.fullmatch(name) else None

# Lambdas look names up at call time, so the existing streaming, download and HLS code is reused unchanged.
localgram.init_app(app, SimpleNamespace(
    database_path=lambda: os.environ.get('SANFLIX_SHARE_DB') or os.path.join(BASE_DIR, 'database', 'localgram.sqlite3'),
    find_item=lambda media_id: share_item(media_id),
    media_path=lambda relative: media_path(relative),
    playback=lambda item: share_playback(item),
    stream=lambda item: stream_video(item['file']),
    hls=lambda item, filename: serve_hls_file(item['id'], filename),
    download=lambda item: download_media(item['id']),
    thumbnail_name=lambda item: share_thumbnail_name(item),
    thumbnail_dir=lambda: THUMBNAILS_DIR,
    client_ip=lambda: client_ip(),
    https=lambda: request_is_https()))

hubroom.init_app(app, SimpleNamespace(
    database_path=lambda: os.environ.get('SANFLIX_HUB_DB') or os.path.join(BASE_DIR, 'database', 'hubroom.sqlite3'),
    https=lambda: request_is_https()))

def announce(*, show_local_url=True):
    if show_local_url:
        print(f"{app.config['SANFLIX_APP_NAME']} - http://localhost:{listen_port()}")
    urls = network_urls()
    if urls:
        print('Other devices on the same Wi-Fi/network can open:')
        for url in urls:
            print('  ' + url)
        print('They sign in with the viewing password.')
    elif listen_host() in {'127.0.0.1', 'localhost', '::1'}:
        print('Network sharing is off. Set SANFLIX_HOST=0.0.0.0 (start.bat does this) to allow other devices.')
    if _dev_generated:
        print('DEVELOPMENT MODE: temporary secrets were generated for this run only.')
        for name, value in _dev_generated.items():
            if name != security_config.SECRET_VAR:
                print(f'  {name}={value}')
    else:
        print('Passwords and the session key come from your environment or sanflix.env.')


def start_library_monitor():
    """Start optional filesystem polling when SANFLIX_LIBRARY_SCAN_INTERVAL_MINUTES is set."""
    interval = os.environ.get('SANFLIX_LIBRARY_SCAN_INTERVAL_MINUTES', '0')
    return media_library_service.start_periodic_scans(_catalog_path(), interval, app.logger)

if __name__ == '__main__':
    if hasattr(sys.stdout, 'reconfigure'):
        sys.stdout.reconfigure(encoding='utf-8', errors='replace')
    announce()
    cleanup_old_hls()
    start_library_monitor()
    print('Development server (SANFLIX_DEV=1). For sharing, run serve.py instead.')
    app.run(host=listen_host(), port=listen_port(), debug=False, use_reloader=False)
