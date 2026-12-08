"""Windows desktop entry point for the Musicdl-Desktop open-source app."""

from __future__ import annotations

import ctypes
import os
import socket
import sys
import threading
import traceback
from contextlib import suppress
from pathlib import Path


def application_dir() -> Path:
    if getattr(sys, 'frozen', False):
        return Path(sys.executable).resolve().parent
    return Path(__file__).resolve().parent


def first_available_port(start: int = 5000, end: int = 5010) -> int:
    for port in range(start, end + 1):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
            try:
                sock.bind(('127.0.0.1', port))
                return port
            except OSError:
                continue
    raise RuntimeError(f'No free local port in {start}-{end}.')


class WindowActions:
    def __init__(self):
        self.window = None
        self._resize_state = None

    def window_minimize(self):
        if self.window:
            self.window.minimize()

    def window_toggle_maximize(self):
        if not self.window:
            return
        from System.Windows.Forms import FormWindowState

        native = self.window.native
        native.WindowState = (
            FormWindowState.Normal
            if native.WindowState == FormWindowState.Maximized
            else FormWindowState.Maximized
        )

    def window_close(self):
        if self.window:
            self.window.destroy()

    def window_begin_resize(self, edge: str):
        if not self.window or edge not in {
            'left', 'right', 'top', 'top-left', 'top-right',
            'bottom', 'bottom-left', 'bottom-right',
        }:
            return False
        self._resize_state = (
            edge,
            self.window.x,
            self.window.y,
            self.window.width,
            self.window.height,
        )
        return True

    def window_update_resize(self, delta_x: float, delta_y: float):
        if not self.window or not self._resize_state:
            return False
        edge, start_x, start_y, start_width, start_height = self._resize_state
        x, y, width, height = start_x, start_y, start_width, start_height
        min_width, min_height = self.window.min_size
        delta_x, delta_y = int(delta_x), int(delta_y)
        if 'left' in edge:
            width = max(min_width, start_width - delta_x)
            x = start_x + start_width - width
        elif 'right' in edge:
            width = max(min_width, start_width + delta_x)
        if 'top' in edge:
            height = max(min_height, start_height - delta_y)
            y = start_y + start_height - height
        elif 'bottom' in edge:
            height = max(min_height, start_height + delta_y)
        self.window.resize(width, height)
        self.window.move(x, y)
        return True

    def window_end_resize(self):
        self._resize_state = None
        return True


def main():
    app_dir = application_dir()
    os.chdir(app_dir)
    os.environ.setdefault('MUSICDL_LOG_DIR', str(app_dir / 'logs'))
    os.environ.setdefault('MUSICDL_DOWNLOAD_DIR', str(app_dir / 'downloads'))
    os.environ.setdefault('MUSICDL_FAVORITES_DIR', str(app_dir / 'favorites'))
    for folder in ('logs', 'downloads', 'favorites'):
        (app_dir / folder).mkdir(exist_ok=True)

    from app import app
    import webview
    from werkzeug.serving import make_server

    port = first_available_port()
    server = make_server('127.0.0.1', port, app, threaded=True)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    actions = WindowActions()
    window = webview.create_window(
        'Musicdl - 声轨',
        f'http://127.0.0.1:{port}',
        width=1280,
        height=820,
        min_size=(1000, 640),
        background_color='#14121b',
        resizable=True,
        frameless=True,
        easy_drag=False,
        shadow=True,
        js_api=actions,
    )
    actions.window = window
    webview.start(
        gui='edgechromium',
        debug=False,
        private_mode=False,
        storage_path=str(app_dir / 'logs' / 'webview'),
    )
    server.shutdown()


if __name__ == '__main__':
    try:
        main()
    except Exception:
        traceback.print_exc()
        with suppress(Exception):
            ctypes.windll.user32.MessageBoxW(
                0,
                'Musicdl 启动失败，请查看 logs\\desktop.log。',
                'Musicdl',
                16,
            )
