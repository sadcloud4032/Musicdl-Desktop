'''
Function:
    A modern web-based music search / download / player powered by musicdl.

    The hard, slow part of musicdl is search: for every track it resolves the real
    audio URL (network round-trips), which is why a naive blocking call feels frozen.
    This server never blocks on that. It drives musicdl's per-result `_search` itself,
    watches the shared result list grow, and streams every track to the browser the
    instant it is resolved (Server-Sent Events). A per-source watchdog abandons any
    source that hangs, so one stuck platform can never freeze the whole UI.

Author:
    Built on top of CharlesPikachu/musicdl.
'''
import hashlib
import os
import re
import time
import uuid
import json
import queue
import threading
import requests
from contextlib import suppress
from flask import Flask, request, Response, jsonify, send_file, send_from_directory, stream_with_context

from musicdl import musicdl


# ---------------------------------------------------------------------------
# configuration
# ---------------------------------------------------------------------------
HERE = os.path.dirname(os.path.abspath(__file__))
STATIC_DIR = os.path.join(HERE, 'static')
DOWNLOAD_DIR = os.path.join(HERE, 'downloads')
FAVORITES_DIR = os.path.join(HERE, 'favorites')
os.makedirs(DOWNLOAD_DIR, exist_ok=True)
os.makedirs(FAVORITES_DIR, exist_ok=True)

# All exposed sources are enabled by default and can be toggled in the UI.
SUPPORTED_SOURCES = {
    'MiguMusicClient':    {'label': '咪咕音乐', 'short': 'Migu',    'default': True},
    'NeteaseMusicClient': {'label': '网易云音乐', 'short': 'Netease', 'default': True},
    'KuwoMusicClient':    {'label': '酷我音乐', 'short': 'Kuwo',    'default': True},
    'QQMusicClient':      {'label': 'QQ音乐',   'short': 'QQ',      'default': True},
}
SOURCE_ORDER = ['MiguMusicClient', 'NeteaseMusicClient', 'KuwoMusicClient', 'QQMusicClient']

SEARCH_SIZE_PER_SOURCE = 10      # enough results to fill one application viewport
PER_SOURCE_TIMEOUT = 35          # seconds before a hanging source is abandoned
RESULT_EXT_TO_MIME = {
    'mp3': 'audio/mpeg', 'flac': 'audio/flac', 'wav': 'audio/wav',
    'm4a': 'audio/mp4', 'aac': 'audio/aac', 'ape': 'audio/x-ape', 'ogg': 'audio/ogg',
}


# ---------------------------------------------------------------------------
# musicdl client manager (one MusicClient, lazily built, holds all sources)
# ---------------------------------------------------------------------------
class ClientManager:
    def __init__(self):
        self._lock = threading.Lock()
        self._mc = None

    def _build(self):
        cfg = {s: {'search_size_per_source': SEARCH_SIZE_PER_SOURCE, 'disable_print': True}
               for s in SUPPORTED_SOURCES}
        return musicdl.MusicClient(music_sources=list(SUPPORTED_SOURCES.keys()),
                                   init_music_clients_cfg=cfg)

    def client(self, source):
        with self._lock:
            if self._mc is None:
                self._mc = self._build()
        return self._mc.music_clients[source]


MANAGER = ClientManager()


# ---------------------------------------------------------------------------
# in-memory registry: token -> resolved track (so play/download need no re-search)
# ---------------------------------------------------------------------------
class TrackRegistry:
    def __init__(self):
        self._lock = threading.Lock()
        self._tracks = {}

    def add(self, song_info, source):
        token = uuid.uuid4().hex[:16]
        client = MANAGER.client(source)
        headers = dict(getattr(client, 'default_download_headers', {}) or {})
        headers.update(dict(getattr(song_info, 'default_download_headers', {}) or {}))
        cookies = dict(getattr(client, 'default_download_cookies', {}) or {})
        cookies.update(dict(getattr(song_info, 'default_download_cookies', {}) or {}))
        with self._lock:
            self._tracks[token] = {
                'song_info': song_info,
                'source': source,
                'headers': headers,
                'cookies': cookies,
            }
        return token

    def get(self, token):
        with self._lock:
            return self._tracks.get(token)


REGISTRY = TrackRegistry()


# ---------------------------------------------------------------------------
# persistent favorites: 320 kbps MP3 cache + original-quality downloads
# ---------------------------------------------------------------------------
class FavoriteStore:
    def __init__(self, root_dir):
        self.root_dir = os.path.abspath(root_dir)
        self.index_path = os.path.join(self.root_dir, 'favorites.json')
        self._lock = threading.RLock()
        self._records = self._load()

    def _load(self):
        try:
            with open(self.index_path, 'r', encoding='utf-8') as fp:
                records = json.load(fp)
            return records if isinstance(records, dict) else {}
        except (OSError, ValueError):
            return {}

    def _save_locked(self):
        os.makedirs(self.root_dir, exist_ok=True)
        tmp_path = self.index_path + '.part'
        with open(tmp_path, 'w', encoding='utf-8') as fp:
            json.dump(self._records, fp, ensure_ascii=False, indent=2)
        os.replace(tmp_path, self.index_path)

    def _path(self, relative_path):
        path = os.path.abspath(os.path.join(self.root_dir, relative_path or ''))
        if path != self.root_dir and not path.startswith(self.root_dir + os.sep):
            raise ValueError('invalid favorite path')
        return path

    def _public_locked(self, record):
        data = dict(record)
        favorite_id = data['id']
        data['token'] = f'fav:{favorite_id}'
        cover_rel = data.get('cover_rel', '')
        data['cover_available'] = bool(cover_rel and os.path.isfile(self._path(cover_rel)))
        data.pop('file_rel', None)
        return data

    def list(self):
        with self._lock:
            records = [self._public_locked(record) for record in self._records.values()]
        return sorted(records, key=lambda item: item.get('created_at', ''), reverse=True)

    def get(self, favorite_id):
        with self._lock:
            record = self._records.get(favorite_id)
            return self._public_locked(record) if record else None

    def add(self, token):
        entry = REGISTRY.get(token)
        if not entry:
            return None, '曲目已过期，请重新搜索后再收藏'
        song = entry['song_info']
        source = entry['source']
        identifier = str(getattr(song, 'identifier', '') or '')
        track_key = f'{source}|{identifier or str(getattr(song, "download_url", ""))}'
        favorite_id = hashlib.sha256(track_key.encode('utf-8')).hexdigest()[:16]
        source_short = SUPPORTED_SOURCES.get(source, {}).get('short', source)
        filename = (
            f'{_safe_name(str(getattr(song, "song_name", "") or "未知曲目"))}'
            f' - {_safe_name(str(getattr(song, "singers", "") or "未知艺人"))}'
            f' [{favorite_id[:6]}].mp3'
        )
        relative_file = f'{source_short}/{filename}'

        with self._lock:
            existing = self._records.get(favorite_id)
            if existing:
                if existing.get('status') in {'ready', 'saving'}:
                    return self._public_locked(existing), ''
                existing['status'] = 'saving'
                existing['message'] = '正在缓存的收藏歌曲…'
            else:
                existing = {
                    'id': favorite_id,
                    'track_key': track_key,
                    'identifier': identifier,
                    'source': source_short,
                    'source_label': SUPPORTED_SOURCES.get(source, {}).get('label', source_short),
                    'song_name': str(getattr(song, 'song_name', '') or '未知曲目'),
                    'singers': str(getattr(song, 'singers', '') or '未知艺人'),
                    'album': str(getattr(song, 'album', '') or ''),
                    'ext': 'mp3',
                    'file_size': '',
                    'duration': str(getattr(song, 'duration', '') or ''),
                    'lossless': False,
                    'lyric': str(getattr(song, 'lyric', '') or ''),
                    'file_rel': relative_file,
                    'cover_rel': '',
                    'status': 'saving',
                    'message': '正在缓存到收藏…',
                    'created_at': time.strftime('%Y-%m-%d %H:%M:%S'),
                    'downloaded_bytes': 0,
                    'total_bytes': int(getattr(song, 'file_size_bytes', 0) or 0),
                }
                self._records[favorite_id] = existing
            self._save_locked()
            public = self._public_locked(existing)

        threading.Thread(
            target=self._save_audio,
            args=(favorite_id, token),
            daemon=True,
        ).start()
        return public, ''

    def _update(self, favorite_id, **fields):
        with self._lock:
            record = self._records.get(favorite_id)
            if not record:
                return
            record.update(fields)
            self._save_locked()

    @staticmethod
    def _transcode_to_320k(source_path, target_path):
        import av

        with av.open(source_path, mode='r') as input_container:
            input_stream = input_container.streams.audio[0]
            resampler = av.AudioResampler(format='s16', layout='stereo', rate=44100)
            with av.open(target_path, mode='w', format='mp3') as output:
                output_stream = output.add_stream('libmp3lame')
                output_stream.rate = 44100
                output_stream.layout = 'stereo'
                output_stream.bit_rate = 320_000
                try:
                    for frame in input_container.decode(input_stream):
                        for converted in resampler.resample(frame):
                            for packet in output_stream.encode(converted):
                                output.mux(packet)
                except Exception:
                    pass
                for converted in resampler.resample(None):
                    for packet in output_stream.encode(converted):
                        output.mux(packet)
                for packet in output_stream.encode():
                    output.mux(packet)

    def _save_audio(self, favorite_id, token):
        entry = REGISTRY.get(token)
        if not entry:
            self._update(favorite_id, status='error', message='收藏条目已过期')
            return
        song = entry['song_info']
        with self._lock:
            record = dict(self._records.get(favorite_id, {}))
        destination = self._path(record.get('file_rel'))
        url = getattr(song, 'download_url', None)
        if not isinstance(url, str) or not url.startswith('http'):
            self._update(favorite_id, status='error', message='无法获取收藏音频地址')
            return

        os.makedirs(os.path.dirname(destination), exist_ok=True)
        original_tmp = destination + '.original.part'
        mp3_tmp = destination + '.part'
        try:
            with requests.get(
                url,
                headers=entry['headers'],
                cookies=entry['cookies'],
                stream=True,
                timeout=(10, 40),
                verify=False,
            ) as response:
                response.raise_for_status()
                total = int(float(response.headers.get('Content-Length', 0) or 0))
                done = 0
                last_update = time.time()
                with open(original_tmp, 'wb') as fp:
                    for chunk in response.iter_content(chunk_size=262144):
                        if not chunk:
                            continue
                        fp.write(chunk)
                        done += len(chunk)
                        if time.time() - last_update >= 0.5:
                            self._update(
                                favorite_id,
                                downloaded_bytes=done,
                                total_bytes=total or done,
                                message='正在缓存到收藏…',
                            )
                            last_update = time.time()

            self._update(
                favorite_id,
                downloaded_bytes=total or done,
                total_bytes=total or done,
                message='正在转换为 320 kbps MP3…',
            )
            self._transcode_to_320k(original_tmp, mp3_tmp)
            if not os.path.isfile(mp3_tmp) or os.path.getsize(mp3_tmp) < 1024:
                raise RuntimeError('收藏音频编码失败')
            os.replace(mp3_tmp, destination)
            with suppress(OSError):
                os.remove(original_tmp)

            final_size = os.path.getsize(destination)
            cover_rel = ''
            cover_url = getattr(song, 'cover_url', None)
            if isinstance(cover_url, str) and cover_url.startswith('http'):
                try:
                    cover = requests.get(
                        cover_url,
                        headers={'User-Agent': entry['headers'].get('User-Agent', 'Mozilla/5.0')},
                        timeout=(8, 20),
                        verify=False,
                    )
                    cover.raise_for_status()
                    content_type = cover.headers.get('Content-Type', 'image/jpeg').lower()
                    cover_ext = 'png' if 'png' in content_type else 'webp' if 'webp' in content_type else 'jpg'
                    cover_rel = os.path.splitext(record['file_rel'])[0] + f'.cover.{cover_ext}'
                    cover_path = self._path(cover_rel)
                    os.makedirs(os.path.dirname(cover_path), exist_ok=True)
                    with open(cover_path, 'wb') as fp:
                        fp.write(cover.content)
                except Exception:
                    cover_rel = ''

            self._update(
                favorite_id,
                status='ready',
                message='',
                downloaded_bytes=final_size,
                total_bytes=final_size,
                cover_rel=cover_rel,
                saved_at=time.strftime('%Y-%m-%d %H:%M:%S'),
                file_size=f'{final_size / 1048576:.2f} MB',
                lossless=False,
                ext='mp3',
            )
        except Exception as err:
            for path in (original_tmp, mp3_tmp):
                with suppress(OSError):
                    os.remove(path)
            self._update(favorite_id, status='error', message=str(err))

    def remove(self, favorite_id):
        with self._lock:
            record = self._records.pop(favorite_id, None)
            if not record:
                return False
            self._save_locked()
        for key in ('file_rel', 'cover_rel'):
            relative = record.get(key)
            if not relative:
                continue
            with suppress(OSError):
                os.remove(self._path(relative))
        return True


FAVORITES = FavoriteStore(FAVORITES_DIR)


class _NullProgress:
    '''A no-op stand-in for rich.Progress so we can call musicdl's `_search`
    without rendering anything to a terminal.'''
    def add_task(self, *a, **k): return 0
    def update(self, *a, **k): pass
    def advance(self, *a, **k): pass
    def __getattr__(self, _): return lambda *a, **k: None


def _track_payload(song_info, token):
    '''Serialize a SongInfo into the minimal JSON the frontend needs.'''
    def s(v):
        return '' if v is None else str(v)
    ext = s(song_info.ext).lower().lstrip('.')
    source = s(song_info.source)
    identifier = s(getattr(song_info, 'identifier', ''))
    track_key = f'{source}|{identifier or s(getattr(song_info, "download_url", ""))}'
    return {
        'token': token,
        'source': SUPPORTED_SOURCES.get(source, {}).get('short', source),
        'source_label': SUPPORTED_SOURCES.get(source, {}).get('label', source),
        'identifier': identifier,
        'track_key': track_key,
        'song_name': s(song_info.song_name) or '未知曲目',
        'singers': s(song_info.singers) or '未知艺人',
        'album': s(song_info.album),
        'ext': ext,
        'file_size': s(song_info.file_size),
        'duration': s(song_info.duration),
        'cover_url': s(song_info.cover_url),
        'has_lyric': bool(getattr(song_info, 'lyric', None)),
        'file_size_bytes': int(getattr(song_info, 'file_size_bytes', 0) or 0),
        'lossless': ext in {'flac', 'wav', 'ape', 'alac'},
    }


# ---------------------------------------------------------------------------
# streaming search: drive musicdl per result, emit each track as it resolves
# ---------------------------------------------------------------------------
def search_stream(keyword, sources):
    '''Generator yielding SSE messages. Every source runs concurrently; each
    resolved track is pushed the moment musicdl appends it to its result list.'''
    out = queue.Queue()
    seen_identifiers = set()
    seen_lock = threading.Lock()
    active = {'n': 0}

    def emit(event, data):
        out.put(f'event: {event}\ndata: {json.dumps(data, ensure_ascii=False)}\n\n')

    def run_source(source):
        try:
            client = MANAGER.client(source)
            progress = _NullProgress()
            try:
                search_urls = client._constructsearchurls(keyword=keyword, rule={}, request_overrides={})
            except Exception as err:
                emit('source_error', {'source': source, 'message': str(err)})
                return
            buckets = [[] for _ in search_urls]
            threads = []
            for i, url in enumerate(search_urls):
                t = threading.Thread(
                    target=_safe_search,
                    args=(client, keyword, url, buckets[i], progress),
                    daemon=True,
                )
                t.start()
                threads.append(t)

            deadline = time.time() + PER_SOURCE_TIMEOUT
            cursors = [0] * len(buckets)
            count = 0
            while True:
                drained = _drain(buckets, cursors, source, seen_identifiers, seen_lock, emit)
                count += drained
                alive = any(t.is_alive() for t in threads)
                if not alive or time.time() > deadline:
                    break
                time.sleep(0.12)
            # final flush of anything that landed at the very end
            count += _drain(buckets, cursors, source, seen_identifiers, seen_lock, emit)
            timed_out = any(t.is_alive() for t in threads)
            emit('source_done', {'source': source, 'count': count, 'timed_out': timed_out})
        except Exception as err:
            emit('source_error', {'source': source, 'message': str(err)})
        finally:
            with seen_lock:
                active['n'] -= 1
                if active['n'] == 0:
                    out.put(None)  # sentinel: all sources finished

    valid = [s for s in SOURCE_ORDER if s in sources]
    if not valid:
        yield 'event: done\ndata: {"count": 0}\n\n'
        return

    active['n'] = len(valid)
    for source in valid:
        emit('source_start', {'source': source,
                              'label': SUPPORTED_SOURCES[source]['label']})
        threading.Thread(target=run_source, args=(source,), daemon=True).start()

    total = 0
    while True:
        msg = out.get()
        if msg is None:
            break
        if msg.startswith('event: result'):
            total += 1
        yield msg
    yield f'event: done\ndata: {{"count": {total}}}\n\n'


def _safe_search(client, keyword, url, bucket, progress):
    try:
        client._search(keyword=keyword, search_url=url, request_overrides={},
                        song_infos=bucket, progress=progress, progress_id=0)
    except Exception:
        pass


def _drain(buckets, cursors, source, seen, lock, emit):
    '''Emit every newly-appeared track across all page buckets; dedup by id.'''
    emitted = 0
    for i, bucket in enumerate(buckets):
        while cursors[i] < len(bucket):
            song_info = bucket[cursors[i]]
            cursors[i] += 1
            try:
                ident = str(getattr(song_info, 'identifier', None))
                with lock:
                    if ident in seen:
                        continue
                    seen.add(ident)
                token = REGISTRY.add(song_info, source)
                emit('result', _track_payload(song_info, token))
                emitted += 1
            except Exception:
                continue
    return emitted


# ---------------------------------------------------------------------------
# downloads: chunked, with live progress, using the musicdl-resolved URL
# ---------------------------------------------------------------------------
DOWNLOADS = {}
DL_LOCK = threading.Lock()


def _safe_name(name):
    name = re.sub(r'[\\/:*?"<>|]', '_', name or 'track').strip()
    return name[:120] or 'track'


def run_download(download_id, token):
    entry = REGISTRY.get(token)
    if not entry:
        _set_dl(download_id, status='error', message='曲目已过期，请重新搜索')
        return
    song = entry['song_info']
    url = getattr(song, 'download_url', None)
    if not isinstance(url, str) or not url.startswith('http'):
        _set_dl(download_id, status='error', message='该曲目没有可用的下载地址')
        return

    source = entry['source']
    sub = os.path.join(DOWNLOAD_DIR, SUPPORTED_SOURCES.get(source, {}).get('short', source))
    os.makedirs(sub, exist_ok=True)
    ext = (str(song.ext) or 'mp3').lstrip('.')
    fname = f"{_safe_name(str(song.song_name))} - {_safe_name(str(song.singers))}.{ext}"
    path = os.path.join(sub, fname)

    try:
        with requests.get(url, headers=entry['headers'], cookies=entry['cookies'],
                          stream=True, timeout=(10, 30), verify=False) as resp:
            resp.raise_for_status()
            total = int(float(resp.headers.get('Content-Length', 0) or 0))
            if total <= 0:
                total = int(getattr(song, 'file_size_bytes', 0) or 0)
            _set_dl(download_id, status='downloading', total=total, downloaded=0,
                    name=fname, path=path)
            done = 0
            last = time.time()
            last_bytes = 0
            tmp = path + '.part'
            with open(tmp, 'wb') as fp:
                for chunk in resp.iter_content(chunk_size=256 * 1024):
                    if not chunk:
                        continue
                    fp.write(chunk)
                    done += len(chunk)
                    now = time.time()
                    if now - last >= 0.25:
                        speed = (done - last_bytes) / (now - last)
                        _set_dl(download_id, downloaded=done, total=total, speed=speed)
                        last, last_bytes = now, done
            os.replace(tmp, path)
            _set_dl(download_id, status='done', downloaded=done,
                    total=total or done, speed=0, name=fname, path=path)
    except Exception as err:
        _set_dl(download_id, status='error', message=str(err))


def _set_dl(download_id, **fields):
    with DL_LOCK:
        rec = DOWNLOADS.setdefault(download_id, {})
        rec.update(fields)
        rec['updated'] = time.time()


def _get_dl(download_id):
    with DL_LOCK:
        return dict(DOWNLOADS.get(download_id, {}))


# ---------------------------------------------------------------------------
# Flask app + routes
# ---------------------------------------------------------------------------
app = Flask(__name__, static_folder=None)
requests.packages.urllib3.disable_warnings()


@app.route('/')
def index():
    return send_from_directory(STATIC_DIR, 'index.html')


@app.route('/static/<path:fname>')
def static_files(fname):
    return send_from_directory(STATIC_DIR, fname)


@app.route('/api/sources')
def api_sources():
    return jsonify([
        {'id': sid, 'label': SUPPORTED_SOURCES[sid]['label'],
         'short': SUPPORTED_SOURCES[sid]['short'], 'default': SUPPORTED_SOURCES[sid]['default']}
        for sid in SOURCE_ORDER
    ])


@app.route('/api/favorites', methods=['GET', 'POST'])
def api_favorites():
    if request.method == 'GET':
        return jsonify(FAVORITES.list())
    data = request.get_json(force=True, silent=True) or {}
    favorite, error = FAVORITES.add(data.get('token'))
    if error:
        return jsonify({'error': error}), 409
    return jsonify({'favorite': favorite})


@app.route('/api/favorites/<favorite_id>/status')
def api_favorite_status(favorite_id):
    favorite = FAVORITES.get(favorite_id)
    if not favorite:
        return jsonify({'error': 'favorite not found'}), 404
    return jsonify(favorite)


@app.route('/api/favorites/<favorite_id>', methods=['DELETE'])
def api_favorite_remove(favorite_id):
    return jsonify({'removed': FAVORITES.remove(favorite_id)})


def _favorite_path(favorite_id, key):
    with FAVORITES._lock:
        record = dict(FAVORITES._records.get(favorite_id, {}))
    relative = record.get(key)
    if not relative:
        return None, record
    path = FAVORITES._path(relative)
    return path if os.path.isfile(path) else None, record


@app.route('/api/favorites/<favorite_id>/stream')
def api_favorite_stream(favorite_id):
    path, record = _favorite_path(favorite_id, 'file_rel')
    if record.get('status') != 'ready' or not path:
        return 'favorite not ready', 404
    return send_file(
        path,
        mimetype=RESULT_EXT_TO_MIME.get(record.get('ext'), 'application/octet-stream'),
        conditional=True,
    )


@app.route('/api/favorites/<favorite_id>/cover')
def api_favorite_cover(favorite_id):
    path, record = _favorite_path(favorite_id, 'cover_rel')
    if not path:
        return '', 404
    return send_file(path, conditional=True)


@app.route('/api/favorites/<favorite_id>/lyric')
def api_favorite_lyric(favorite_id):
    favorite = FAVORITES.get(favorite_id)
    if not favorite:
        return jsonify({'lyric': ''})
    return jsonify({'lyric': favorite.get('lyric', '') or ''})


@app.route('/api/favorites/<favorite_id>/file')
def api_favorite_file(favorite_id):
    path, record = _favorite_path(favorite_id, 'file_rel')
    if record.get('status') != 'ready' or not path:
        return 'favorite not ready', 404
    return send_file(path, as_attachment=True)


@app.route('/api/search')
def api_search():
    keyword = (request.args.get('q') or '').strip()
    raw_sources = (request.args.get('sources') or '').strip()
    sources = [s for s in raw_sources.split(',') if s in SUPPORTED_SOURCES]
    if not sources:
        sources = [s for s in SOURCE_ORDER if SUPPORTED_SOURCES[s]['default']]
    if not keyword:
        return jsonify({'error': '请输入搜索关键词'}), 400

    @stream_with_context
    def generate():
        yield 'retry: 10000\n\n'
        for msg in search_stream(keyword, sources):
            yield msg

    return Response(generate(), mimetype='text/event-stream',
                    headers={'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no'})


@app.route('/api/stream/<token>')
def api_stream(token):
    '''Proxy the upstream audio with Range support so <audio> can seek.'''
    entry = REGISTRY.get(token)
    if not entry:
        return 'expired', 404
    song = entry['song_info']
    url = getattr(song, 'download_url', None)
    if not isinstance(url, str) or not url.startswith('http'):
        return 'no audio url', 404

    upstream_headers = dict(entry['headers'])
    range_header = request.headers.get('Range')
    if range_header:
        upstream_headers['Range'] = range_header

    try:
        up = requests.get(url, headers=upstream_headers, cookies=entry['cookies'],
                          stream=True, timeout=(10, 30), verify=False)
    except Exception as err:
        return f'upstream error: {err}', 502

    ext = (str(song.ext) or 'mp3').lstrip('.').lower()
    resp_headers = {
        'Content-Type': RESULT_EXT_TO_MIME.get(ext, 'application/octet-stream'),
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'no-cache',
    }
    for h in ('Content-Length', 'Content-Range'):
        if h in up.headers:
            resp_headers[h] = up.headers[h]

    def generate():
        try:
            for chunk in up.iter_content(chunk_size=64 * 1024):
                if chunk:
                    yield chunk
        finally:
            up.close()

    return Response(stream_with_context(generate()), status=up.status_code,
                    headers=resp_headers)


@app.route('/api/cover/<token>')
def api_cover(token):
    '''Proxy cover art (some hosts block hotlinking / need referer).'''
    entry = REGISTRY.get(token)
    if not entry:
        return '', 404
    url = getattr(entry['song_info'], 'cover_url', None)
    if not isinstance(url, str) or not url.startswith('http'):
        return '', 404
    try:
        up = requests.get(url, headers={'User-Agent': entry['headers'].get('User-Agent', 'Mozilla/5.0')},
                          timeout=(10, 20), verify=False)
        return Response(up.content, status=up.status_code,
                        headers={'Content-Type': up.headers.get('Content-Type', 'image/jpeg'),
                                 'Cache-Control': 'public, max-age=86400'})
    except Exception:
        return '', 502


@app.route('/api/lyric/<token>')
def api_lyric(token):
    entry = REGISTRY.get(token)
    if not entry:
        return jsonify({'lyric': ''})
    return jsonify({'lyric': getattr(entry['song_info'], 'lyric', '') or ''})


@app.route('/api/download', methods=['POST'])
def api_download():
    data = request.get_json(force=True, silent=True) or {}
    token = data.get('token')
    entry = REGISTRY.get(token)
    if not entry:
        return jsonify({'error': '曲目已过期，请重新搜索'}), 404
    download_id = uuid.uuid4().hex[:16]
    _set_dl(download_id, status='starting', downloaded=0, total=0,
            name=str(entry['song_info'].song_name))
    threading.Thread(target=run_download, args=(download_id, token), daemon=True).start()
    return jsonify({'download_id': download_id})


@app.route('/api/download/<download_id>/progress')
def api_download_progress(download_id):
    @stream_with_context
    def generate():
        yield 'retry: 10000\n\n'
        while True:
            rec = _get_dl(download_id)
            if not rec:
                yield 'event: error\ndata: {"message":"unknown download"}\n\n'
                return
            yield f'event: progress\ndata: {json.dumps(rec, ensure_ascii=False)}\n\n'
            if rec.get('status') in ('done', 'error'):
                return
            time.sleep(0.3)

    return Response(generate(), mimetype='text/event-stream',
                    headers={'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no'})


@app.route('/api/file/<download_id>')
def api_file(download_id):
    rec = _get_dl(download_id)
    if not rec or rec.get('status') != 'done' or not rec.get('path'):
        return 'not ready', 404
    path = rec['path']
    return send_from_directory(os.path.dirname(path), os.path.basename(path), as_attachment=True)


if __name__ == '__main__':
    port = int(os.environ.get('PORT', 5000))
    print(f'\n  🎵  Music player running at  http://127.0.0.1:{port}\n')
    app.run(host='127.0.0.1', port=port, threaded=True, debug=False)
