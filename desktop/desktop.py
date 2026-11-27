"""Windows karaoke shell that hosts real Chrome app windows beside its controls."""
from __future__ import annotations

import ctypes
import functools
import http.server
import json
import os
import re
import subprocess
import sys
import threading
import time
import tkinter as tk
import tkinter.filedialog as filedialog
import tkinter.messagebox as messagebox
import tkinter.ttk as ttk
import urllib.parse
from pathlib import Path

from ctypes import wintypes

APP_DIR = Path(__file__).resolve().parent
if getattr(sys, "frozen", False):
    APP_DIR = Path(sys._MEIPASS) / "desktop"
ASSET_DIR = APP_DIR / "assets"
BASE_DIR = Path(os.environ.get("LOCALAPPDATA", str(Path.home()))) / "WooriKaraoke"
LIBRARY_FILE = BASE_DIR / "library.json"
VIDEO_EXTENSIONS = {".mp4", ".m4v", ".webm", ".mov", ".mkv", ".avi", ".mp3", ".m4a", ".wav", ".flac", ".ogg"}

user32 = ctypes.WinDLL("user32", use_last_error=True)
EnumWindowsProc = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
GWL_STYLE = -16
WS_CHILD = 0x40000000
WS_POPUP = 0x80000000
WS_CAPTION = 0x00C00000
WS_THICKFRAME = 0x00040000
WS_SYSMENU = 0x00080000
WS_MINIMIZEBOX = 0x00020000
WS_MAXIMIZEBOX = 0x00010000
SWP_NOZORDER = 0x0004
SWP_FRAMECHANGED = 0x0020
SWP_SHOWWINDOW = 0x0040
WM_CLOSE = 0x0010
VK_MENU = 0x12
VK_LEFT = 0x25
VK_RIGHT = 0x27
VK_R = 0x52
KEYEVENTF_KEYUP = 0x0002

user32.EnumWindows.argtypes = [EnumWindowsProc, wintypes.LPARAM]
user32.EnumWindows.restype = wintypes.BOOL
user32.GetClassNameW.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]
user32.GetClassNameW.restype = ctypes.c_int
user32.IsWindowVisible.argtypes = [wintypes.HWND]
user32.IsWindowVisible.restype = wintypes.BOOL
user32.GetWindowTextLengthW.argtypes = [wintypes.HWND]
user32.GetWindowTextLengthW.restype = ctypes.c_int
user32.GetWindowTextW.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]
user32.GetWindowTextW.restype = ctypes.c_int
user32.GetWindowLongW.argtypes = [wintypes.HWND, ctypes.c_int]
user32.GetWindowLongW.restype = ctypes.c_long
user32.SetWindowLongW.argtypes = [wintypes.HWND, ctypes.c_int, ctypes.c_long]
user32.SetWindowLongW.restype = ctypes.c_long
user32.SetParent.argtypes = [wintypes.HWND, wintypes.HWND]
user32.SetParent.restype = wintypes.HWND
user32.ShowWindow.argtypes = [wintypes.HWND, ctypes.c_int]
user32.ShowWindow.restype = wintypes.BOOL
user32.SetWindowPos.argtypes = [wintypes.HWND, wintypes.HWND, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int, wintypes.UINT]
user32.SetWindowPos.restype = wintypes.BOOL
user32.PostMessageW.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]
user32.PostMessageW.restype = wintypes.BOOL
user32.SetForegroundWindow.argtypes = [wintypes.HWND]
user32.SetForegroundWindow.restype = wintypes.BOOL
user32.keybd_event.argtypes = [wintypes.BYTE, wintypes.BYTE, wintypes.DWORD, ctypes.c_size_t]


def chrome_path() -> Path | None:
    candidates = [
        Path(os.environ.get("PROGRAMFILES", r"C:\Program Files")) / "Google/Chrome/Application/chrome.exe",
        Path(os.environ.get("PROGRAMFILES(X86)", r"C:\Program Files (x86)")) / "Google/Chrome/Application/chrome.exe",
        Path(os.environ.get("LOCALAPPDATA", "")) / "Google/Chrome/Application/chrome.exe",
    ]
    return next((p for p in candidates if p.is_file()), None)


def enum_chrome_windows() -> list[int]:
    found: list[int] = []

    @EnumWindowsProc
    def callback(hwnd: int, _lparam: int) -> bool:
        cls = ctypes.create_unicode_buffer(128)
        user32.GetClassNameW(hwnd, cls, len(cls))
        if cls.value == "Chrome_WidgetWin_1" and user32.IsWindowVisible(hwnd):
            found.append(hwnd)
        return True

    user32.EnumWindows(callback, 0)
    return found


def window_text(hwnd: int) -> str:
    length = user32.GetWindowTextLengthW(hwnd)
    buff = ctypes.create_unicode_buffer(length + 2)
    user32.GetWindowTextW(hwnd, buff, len(buff))
    return buff.value


class ChromePane:
    def __init__(self, parent: tk.Widget, chrome: Path, status):
        self.parent = parent
        self.chrome = chrome
        self.status = status
        self.hwnd: int | None = None
        self.frame_id: int | None = None
        self.parent.bind("<Configure>", self._resize, add="+")

    def open(self, url: str) -> bool:
        self.close()
        self.parent.update_idletasks()
        self.frame_id = self.parent.winfo_id()
        before = set(enum_chrome_windows())
        args = [str(self.chrome), "--no-first-run", "--no-default-browser-check", f"--app={url}"]
        try:
            subprocess.Popen(args, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        except OSError as exc:
            self.status(f"Chrome을 실행하지 못했어요: {exc}")
            return False
        deadline = time.time() + 18
        hwnd = None
        while time.time() < deadline:
            new_windows = [h for h in enum_chrome_windows() if h not in before]
            if new_windows:
                hwnd = new_windows[-1]
                break
            time.sleep(0.2)
        if not hwnd:
            self.status("Chrome 창을 찾지 못했어요. Chrome을 닫고 다시 시도해 주세요.")
            return False
        self.hwnd = hwnd
        style = user32.GetWindowLongW(hwnd, GWL_STYLE)
        style = (style | WS_CHILD) & ~(WS_POPUP | WS_CAPTION | WS_THICKFRAME | WS_SYSMENU | WS_MINIMIZEBOX | WS_MAXIMIZEBOX)
        user32.SetWindowLongW(hwnd, GWL_STYLE, style)
        user32.SetParent(hwnd, self.frame_id)
        user32.ShowWindow(hwnd, 5)
        self._resize()
        self.status(f"Chrome 화면 연결됨 · {window_text(hwnd) or 'YouTube'}")
        return True

    def _resize(self, _event=None) -> None:
        if not self.hwnd or not user32.IsWindow(self.hwnd):
            return
        self.parent.update_idletasks()
        width = max(1, self.parent.winfo_width())
        height = max(1, self.parent.winfo_height())
        user32.SetWindowPos(self.hwnd, 0, 0, 0, width, height, SWP_NOZORDER | SWP_FRAMECHANGED | SWP_SHOWWINDOW)

    def key(self, *keys: int) -> None:
        if not self.hwnd:
            return
        user32.SetForegroundWindow(self.hwnd)
        for key in keys:
            user32.keybd_event(key, 0, 0, 0)
        for key in reversed(keys):
            user32.keybd_event(key, 0, KEYEVENTF_KEYUP, 0)

    def close(self) -> None:
        if self.hwnd and user32.IsWindow(self.hwnd):
            user32.PostMessageW(self.hwnd, WM_CLOSE, 0, 0)
        self.hwnd = None


class KaraokeApp:
    def __init__(self, root: tk.Tk):
        self.root = root
        self.chrome = chrome_path()
        self.server: http.server.ThreadingHTTPServer | None = None
        self.server_thread: threading.Thread | None = None
        self.library: list[dict[str, str]] = []
        self.library_folder = ""
        self.items_by_iid: dict[str, dict[str, str]] = {}
        self.root.title("우리 집 노래방")
        self.root.geometry("1500x900")
        self.root.minsize(1230, 680)
        self.root.configure(bg="#111214")
        self._style()
        self._load_settings()
        self._build()
        self.video_pane = ChromePane(self.video_host, self.chrome, self.set_status) if self.chrome else None
        self.effects_pane = ChromePane(self.effects_host, self.chrome, self.set_status) if self.chrome else None
        self._refresh_library()
        self.root.protocol("WM_DELETE_WINDOW", self.close)
        self.root.after(650, self._start_embedded_pages)

    def _style(self):
        style = ttk.Style()
        style.theme_use("clam")
        style.configure("Treeview", background="#1b1d20", foreground="#eeeee9", fieldbackground="#1b1d20", borderwidth=0, rowheight=31)
        style.configure("Treeview.Heading", background="#25272b", foreground="#d7d8d2", borderwidth=0, font=("Segoe UI", 9, "bold"))
        style.map("Treeview", background=[("selected", "#526b2d")], foreground=[("selected", "#ffffff")])
        style.configure("Vertical.TScrollbar", background="#303238", troughcolor="#191a1c", bordercolor="#191a1c", arrowcolor="#c7f36b")

    def _load_settings(self):
        BASE_DIR.mkdir(parents=True, exist_ok=True)
        if LIBRARY_FILE.exists():
            try:
                data = json.loads(LIBRARY_FILE.read_text(encoding="utf-8"))
                self.library = data.get("items", [])
                self.library_folder = data.get("folder", "")
            except (OSError, json.JSONDecodeError):
                self.library = []

    def _save_settings(self):
        BASE_DIR.mkdir(parents=True, exist_ok=True)
        LIBRARY_FILE.write_text(json.dumps({"folder": self.library_folder, "items": self.library}, ensure_ascii=False, indent=2), encoding="utf-8")

    def _build(self):
        top = tk.Frame(self.root, bg="#17191c", height=70, padx=16, pady=10)
        top.pack(side="top", fill="x")
        tk.Label(top, text="♪  우리 집 노래방", bg="#17191c", fg="#f6f5f1", font=("Segoe UI", 16, "bold")).pack(side="left", padx=(0, 18))
        nav = tk.Frame(top, bg="#17191c")
        nav.pack(side="left", fill="x", expand=True)
        self.url_var = tk.StringVar(value="https://www.youtube.com/")
        self.url_entry = tk.Entry(nav, textvariable=self.url_var, bg="#24262a", fg="#ededeb", insertbackground="#fff", relief="flat", font=("Segoe UI", 10))
        self.url_entry.pack(side="left", fill="x", expand=True, ipady=9, padx=(0, 7))
        self.url_entry.bind("<Return>", lambda _e: self.open_url())
        self._button(nav, "열기", self.open_url, accent=True).pack(side="left", padx=3)
        self._button(nav, "뒤로", lambda: self.video_pane and self.video_pane.key(VK_MENU, VK_LEFT)).pack(side="left", padx=3)
        self._button(nav, "앞으로", lambda: self.video_pane and self.video_pane.key(VK_MENU, VK_RIGHT)).pack(side="left", padx=3)
        self._button(nav, "새로고침", lambda: self.video_pane and self.video_pane.key(0x11, VK_R)).pack(side="left", padx=3)

        body = tk.Frame(self.root, bg="#111214")
        body.pack(fill="both", expand=True, padx=12, pady=(12, 8))
        body.grid_rowconfigure(0, weight=1)
        body.grid_columnconfigure(0, weight=0, minsize=300)
        body.grid_columnconfigure(1, weight=1, minsize=500)
        body.grid_columnconfigure(2, weight=0, minsize=315)

        library_panel = tk.Frame(body, bg="#191b1f", highlightbackground="#303238", highlightthickness=1)
        library_panel.grid(row=0, column=0, sticky="nsew", padx=(0, 8))
        tk.Label(library_panel, text="내 곡 목록", bg="#191b1f", fg="#f4f3ef", font=("Segoe UI", 14, "bold")).pack(anchor="w", padx=14, pady=(14, 4))
        self.folder_label = tk.Label(library_panel, text="폴더를 선택해 영상/음원 추가", bg="#191b1f", fg="#a3a6ae", font=("Segoe UI", 9), anchor="w", wraplength=270)
        self.folder_label.pack(fill="x", padx=14, pady=(0, 10))
        if self.library_folder:
            self.folder_label.config(text=self.library_folder)
        button_row = tk.Frame(library_panel, bg="#191b1f")
        button_row.pack(fill="x", padx=10, pady=(0, 8))
        self._button(button_row, "폴더 추가", self.choose_folder, accent=True).pack(side="left", padx=3)
        self._button(button_row, "파일 추가", self.add_files).pack(side="left", padx=3)
        self._button(button_row, "정보 수정", self.edit_selected).pack(side="left", padx=3)
        tree_frame = tk.Frame(library_panel, bg="#191b1f")
        tree_frame.pack(fill="both", expand=True, padx=9, pady=(0, 9))
        self.tree = ttk.Treeview(tree_frame, columns=("title", "artist", "filename"), show="headings", selectmode="browse")
        self.tree.heading("title", text="곡명")
        self.tree.heading("artist", text="가수")
        self.tree.heading("filename", text="파일명")
        self.tree.column("title", width=105, minwidth=80)
        self.tree.column("artist", width=82, minwidth=60)
        self.tree.column("filename", width=120, minwidth=80)
        scroll = ttk.Scrollbar(tree_frame, orient="vertical", command=self.tree.yview)
        self.tree.configure(yscrollcommand=scroll.set)
        self.tree.pack(side="left", fill="both", expand=True)
        scroll.pack(side="right", fill="y")
        self.tree.bind("<Double-1>", self.play_selected)
        self.tree.bind("<Return>", self.play_selected)
        tk.Label(library_panel, text="목록을 두 번 눌러 재생 · 파일은 PC에 그대로 보관", bg="#191b1f", fg="#92959d", font=("Segoe UI", 8), anchor="w", wraplength=270).pack(fill="x", padx=14, pady=(0, 12))

        video_panel = tk.Frame(body, bg="#090a0b", highlightbackground="#303238", highlightthickness=1)
        video_panel.grid(row=0, column=1, sticky="nsew", padx=8)
        self.video_host = tk.Frame(video_panel, bg="#08090a", bd=0, highlightthickness=0)
        self.video_host.pack(fill="both", expand=True)
        self.video_placeholder = tk.Label(self.video_host, text="YouTube 링크를 위에 입력하거나\n왼쪽 목록에서 곡을 선택하세요", bg="#08090a", fg="#b7bbc2", font=("Segoe UI", 15), justify="center")
        self.video_placeholder.place(relx=.5, rely=.5, anchor="center")

        effects_panel = tk.Frame(body, bg="#191b1f", highlightbackground="#303238", highlightthickness=1)
        effects_panel.grid(row=0, column=2, sticky="nsew", padx=(8, 0))
        tk.Label(effects_panel, text="마이크 효과", bg="#191b1f", fg="#f4f3ef", font=("Segoe UI", 14, "bold")).pack(anchor="w", padx=13, pady=(12, 6))
        self.effects_host = tk.Frame(effects_panel, bg="#111214", bd=0, highlightthickness=0)
        self.effects_host.pack(fill="both", expand=True, padx=6, pady=(0, 6))

        bottom = tk.Frame(self.root, bg="#111214", height=30)
        bottom.pack(side="bottom", fill="x", padx=15, pady=(0, 8))
        self.status_var = tk.StringVar(value="Chrome 브라우저를 준비하고 있어요")
        tk.Label(bottom, textvariable=self.status_var, bg="#111214", fg="#b9bbc1", font=("Segoe UI", 9), anchor="w").pack(fill="x")

    def _button(self, parent, text, command, accent=False):
        return tk.Button(parent, text=text, command=command, bg="#c7f36b" if accent else "#2a2d31", fg="#15170f" if accent else "#e6e7e2", activebackground="#d4fa83" if accent else "#3a3d43", activeforeground="#111", relief="flat", bd=0, padx=10, pady=7, font=("Segoe UI", 9, "bold" if accent else "normal"), cursor="hand2")

    def set_status(self, text: str):
        self.status_var.set(text)

    def _start_embedded_pages(self):
        if not self.chrome:
            self.set_status("Chrome을 찾지 못했어요. Google Chrome을 설치해 주세요.")
            return
        if not self._start_local_server():
            return
        self.root.update_idletasks()
        effects_url = f"http://127.0.0.1:{self.server.server_address[1]}/controls.html"
        if self.effects_pane and self.effects_pane.open(effects_url):
            self.set_status("오른쪽 마이크 효과 패널을 열었어요. 마이크 연결을 눌러 시작하세요.")
        self.root.after(250, self.open_url)

    def _start_local_server(self) -> bool:
        try:
            handler = functools.partial(http.server.SimpleHTTPRequestHandler, directory=str(ASSET_DIR))
            self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
            self.server.daemon_threads = True
            self.server_thread = threading.Thread(target=self.server.serve_forever, daemon=True)
            self.server_thread.start()
            return True
        except OSError as exc:
            self.set_status(f"마이크 효과 패널을 준비하지 못했어요: {exc}")
            return False

    def open_url(self):
        if not self.video_pane:
            self.set_status("Chrome을 찾지 못했어요. Google Chrome을 설치해 주세요.")
            return
        raw = self.url_var.get().strip()
        try:
            parsed = urllib.parse.urlparse(raw if "://" in raw else "https://" + raw)
        except ValueError:
            parsed = None
        if not parsed or parsed.scheme not in {"http", "https"} or not (parsed.hostname == "youtu.be" or parsed.hostname == "youtube.com" or (parsed.hostname or "").endswith(".youtube.com")):
            self.set_status("YouTube 주소를 입력해 주세요 (youtube.com 또는 youtu.be).")
            return
        url = urllib.parse.urlunparse(parsed)
        self.url_var.set(url)
        self.video_placeholder.place_forget()
        if self.video_pane.open(url):
            self.set_status("YouTube 페이지를 Chrome에서 열었어요. 필요한 경우 Premium 계정에 로그인하세요.")

    def _load_settings_folder(self):
        self.folder_label.config(text=self.library_folder or "폴더를 선택해 영상/음원 추가")

    def choose_folder(self):
        selected = filedialog.askdirectory(title="노래 파일이 있는 폴더 선택", initialdir=self.library_folder or str(Path.home()))
        if not selected:
            return
        self.library_folder = selected
        self.folder_label.config(text=selected)
        self.library = []
        for path in Path(selected).rglob("*"):
            if path.is_file() and path.suffix.lower() in VIDEO_EXTENSIONS:
                self.library.append(self._entry(path))
        self._save_settings()
        self._refresh_library()
        self.set_status(f"{len(self.library)}개 파일을 목록에 추가했어요.")

    def add_files(self):
        paths = filedialog.askopenfilenames(title="노래방 영상/음원 선택", filetypes=[("미디어 파일", "*.mp4 *.m4v *.webm *.mov *.mkv *.avi *.mp3 *.m4a *.wav *.flac *.ogg"), ("모든 파일", "*.*")])
        known = {item["path"] for item in self.library}
        for raw in paths:
            p = Path(raw)
            if str(p) not in known:
                self.library.append(self._entry(p))
        self._save_settings()
        self._refresh_library()

    @staticmethod
    def _entry(path: Path) -> dict[str, str]:
        stem = path.stem
        if " - " in stem:
            title, artist = stem.rsplit(" - ", 1)
        else:
            title, artist = stem, ""
        return {"path": str(path), "title": title.strip(), "artist": artist.strip(), "filename": path.name}

    def _refresh_library(self):
        self.items_by_iid.clear()
        for iid in self.tree.get_children():
            self.tree.delete(iid)
        retained = []
        for item in self.library:
            if not Path(item.get("path", "")).is_file():
                continue
            retained.append(item)
            iid = self.tree.insert("", "end", values=(item.get("title", ""), item.get("artist", ""), item.get("filename", "")))
            self.items_by_iid[iid] = item
        if len(retained) != len(self.library):
            self.library = retained
            self._save_settings()

    def _selected(self):
        selected = self.tree.selection()
        return self.items_by_iid.get(selected[0]) if selected else None

    def play_selected(self, _event=None):
        item = self._selected()
        if not item:
            return
        self.url_var.set(Path(item["path"]).as_uri())
        if self.video_pane and self.video_pane.open(Path(item["path"]).as_uri()):
            self.set_status(f"재생 중: {item.get('title','')} · {item.get('artist','')}")

    def edit_selected(self):
        item = self._selected()
        if not item:
            messagebox.showinfo("곡 정보", "먼저 목록에서 곡을 선택해 주세요.")
            return
        dialog = tk.Toplevel(self.root)
        dialog.title("곡 정보 수정")
        dialog.configure(bg="#191b1f")
        dialog.resizable(False, False)
        fields = [("곡명", "title"), ("가수명", "artist")]
        vars_ = {}
        for row, (label, key) in enumerate(fields):
            tk.Label(dialog, text=label, bg="#191b1f", fg="#eee", font=("Segoe UI", 10)).grid(row=row, column=0, padx=12, pady=9, sticky="w")
            value = tk.StringVar(value=item.get(key, ""))
            vars_[key] = value
            tk.Entry(dialog, textvariable=value, bg="#2a2c30", fg="#fff", insertbackground="#fff", relief="flat", width=34).grid(row=row, column=1, padx=12, pady=9)

        def save():
            item.update({key: val.get().strip() for key, val in vars_.items()})
            self._save_settings()
            self._refresh_library()
            dialog.destroy()

        self._button(dialog, "저장", save, accent=True).grid(row=2, column=1, padx=12, pady=12, sticky="e")

    def close(self):
        if self.video_pane:
            self.video_pane.close()
        if self.effects_pane:
            self.effects_pane.close()
        if self.server:
            self.server.shutdown()
            self.server.server_close()
        self.root.destroy()


def main():
    root = tk.Tk()
    app = KaraokeApp(root)
    root.mainloop()


if __name__ == "__main__":
    main()
