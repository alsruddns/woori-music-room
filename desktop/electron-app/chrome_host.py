"""Display an installed Chrome app in a clipped child window of the karaoke app."""
import ctypes
from ctypes import wintypes
import json
import os
from pathlib import Path
from queue import Empty, Queue
import subprocess
import sys
from threading import Thread
import time
from urllib.parse import urlsplit

import uiautomation as automation
from comtypes import COMError

user32 = ctypes.WinDLL("user32", use_last_error=True)
EnumWindowsProc = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)

GWL_STYLE = -16
GWL_EXSTYLE = -20
WS_CHILD = 0x40000000
WS_CLIPCHILDREN = 0x02000000
WS_CLIPSIBLINGS = 0x04000000
WS_POPUP = 0x80000000
WS_OVERLAPPEDWINDOW = 0x00CF0000
WS_EX_APPWINDOW = 0x00040000
SWP_NOACTIVATE = 0x0010
SWP_FRAMECHANGED = 0x0020
SWP_SHOWWINDOW = 0x0040
SWP_HIDEWINDOW = 0x0080
WM_CLOSE = 0x0010
PM_REMOVE = 0x0001
ADDRESS_FIELD_ID = "view_1012"


def bind(name, result_type, *argument_types):
    function = getattr(user32, name)
    function.restype = result_type
    function.argtypes = argument_types
    return function


enum_windows = bind("EnumWindows", wintypes.BOOL, EnumWindowsProc, wintypes.LPARAM)
get_class_name = bind("GetClassNameW", ctypes.c_int, wintypes.HWND, wintypes.LPWSTR, ctypes.c_int)
get_window_pid = bind("GetWindowThreadProcessId", wintypes.DWORD, wintypes.HWND, ctypes.POINTER(wintypes.DWORD))
get_window_long = bind("GetWindowLongW", ctypes.c_long, wintypes.HWND, ctypes.c_int)
set_window_long = bind("SetWindowLongW", ctypes.c_long, wintypes.HWND, ctypes.c_int, ctypes.c_long)
set_parent = bind("SetParent", wintypes.HWND, wintypes.HWND, wintypes.HWND)
set_window_pos = bind(
    "SetWindowPos", wintypes.BOOL, wintypes.HWND, wintypes.HWND,
    ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int, wintypes.UINT,
)
post_message = bind("PostMessageW", wintypes.BOOL, wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM)
create_window = bind(
    "CreateWindowExW", wintypes.HWND, wintypes.DWORD, wintypes.LPCWSTR,
    wintypes.LPCWSTR, wintypes.DWORD, ctypes.c_int, ctypes.c_int,
    ctypes.c_int, ctypes.c_int, wintypes.HWND, wintypes.HMENU, wintypes.HINSTANCE, wintypes.LPVOID,
)
set_dpi = bind("SetProcessDpiAwarenessContext", wintypes.BOOL, ctypes.c_void_p)
peek_message = bind(
    "PeekMessageW", wintypes.BOOL, ctypes.POINTER(wintypes.MSG),
    wintypes.HWND, wintypes.UINT, wintypes.UINT, wintypes.UINT,
)
translate_message = bind("TranslateMessage", wintypes.BOOL, ctypes.POINTER(wintypes.MSG))
dispatch_message = bind("DispatchMessageW", wintypes.LPARAM, ctypes.POINTER(wintypes.MSG))


def emit(message, **extra):
    print(json.dumps({"message": message, **extra}, ensure_ascii=False), flush=True)


def chrome_path():
    for name in ("PROGRAMFILES", "PROGRAMFILES(X86)", "LOCALAPPDATA"):
        root = os.environ.get(name)
        if root:
            candidate = Path(root) / "Google" / "Chrome" / "Application" / "chrome.exe"
            if candidate.is_file():
                return candidate
    return None


def find_chrome_window(pid):
    found = []

    @EnumWindowsProc
    def visit(hwnd, _):
        owner_pid = wintypes.DWORD()
        get_window_pid(hwnd, ctypes.byref(owner_pid))
        if owner_pid.value == pid:
            name = ctypes.create_unicode_buffer(64)
            get_class_name(hwnd, name, len(name))
            if name.value == "Chrome_WidgetWin_1":
                found.append(hwnd)
                return False
        return True

    enum_windows(visit, 0)
    return found[0] if found else None


def attach_chrome(hwnd, clip):
    # Keep Chrome's entire window tree together so its compositor keeps painting.
    set_window_pos(hwnd, None, -32000, -32000, 1, 1, SWP_NOACTIVATE | SWP_HIDEWINDOW)
    style = get_window_long(hwnd, GWL_STYLE)
    set_window_long(hwnd, GWL_STYLE, (style & ~(WS_POPUP | WS_OVERLAPPEDWINDOW)) | WS_CHILD | WS_CLIPSIBLINGS)
    set_window_long(hwnd, GWL_EXSTYLE, get_window_long(hwnd, GWL_EXSTYLE) & ~WS_EX_APPWINDOW)
    ctypes.set_last_error(0)
    previous = set_parent(hwnd, clip)
    error = ctypes.get_last_error()
    if not previous and error:
        raise ctypes.WinError(error)


def layout(clip, hwnd, rect, *, frame_changed=False):
    scale = rect["scale"]
    x, y = round(rect["x"] * scale), round(rect["y"] * scale)
    width, height = max(1, round(rect["width"] * scale)), max(1, round(rect["height"] * scale))
    flags = SWP_NOACTIVATE | SWP_SHOWWINDOW
    if not set_window_pos(hwnd, None, 0, 0, width, height, flags | (SWP_FRAMECHANGED if frame_changed else 0)):
        raise ctypes.WinError(ctypes.get_last_error())
    if not set_window_pos(clip, None, x, y, width, height, flags):
        raise ctypes.WinError(ctypes.get_last_error())


def address_field(hwnd):
    root = automation.ControlFromHandle(hwnd)
    if root is None:
        return None
    address = root.EditControl(
        searchDepth=9,
        Compare=lambda control, depth: (
            control.AutomationId == ADDRESS_FIELD_ID or control.ClassName == "OmniboxViewViews"
        ),
    )
    return address if address.Exists(0) else None


def report_page(address, previous):
    if address.HasKeyboardFocus:
        return previous
    raw = address.GetValuePattern().Value
    # Chrome can omit the HTTPS scheme in its address bar.
    url = raw if "://" in raw else f"https://{raw}"
    parsed = urlsplit(url)
    if parsed.hostname in {"youtube.com", "www.youtube.com", "m.youtube.com", "music.youtube.com"} and parsed.path == "/watch":
        if url != previous:
            emit("", url=url)
        return url
    return None


def control_browser(address, command, pid):
    action = command["action"]
    if address is None or not address.SetFocus():
        return False
    focused = automation.GetFocusedControl()
    if focused is None or focused.ProcessId != pid or not automation.ControlsAreSame(address, focused):
        return False
    if action == "navigate":
        value = address.GetValuePattern()
        if value is None or not value.SetValue(command["url"], waitTime=0):
            return False
        keys = "{Enter}"
    else:
        keys = {"back": "{Alt}{Left}", "forward": "{Alt}{Right}", "reload": "{F5}"}[action]
    automation.SendKeys(keys, waitTime=0)
    return True


def run_window(clip, hwnd, process):
    commands = Queue()

    def read_commands():
        try:
            for line in sys.stdin:
                commands.put(json.loads(line))
        finally:
            commands.put({"action": "quit"})

    Thread(target=read_commands, daemon=True).start()
    message = wintypes.MSG()
    next_check = 0
    previous = None
    while process.poll() is None:
        while peek_message(ctypes.byref(message), None, 0, 0, PM_REMOVE):
            translate_message(ctypes.byref(message))
            dispatch_message(ctypes.byref(message))
        if time.monotonic() >= next_check:
            next_check = time.monotonic() + 1.5
            try:
                address = address_field(hwnd)
                if address is not None:
                    previous = report_page(address, previous)
            except (COMError, OSError, LookupError, ValueError):
                pass
        try:
            command = commands.get(timeout=0.025)
        except Empty:
            continue
        if command["action"] == "quit":
            return
        if command["action"] == "resize":
            layout(clip, hwnd, command)
        elif "id" in command:
            try:
                ok = control_browser(address_field(hwnd), command, process.pid)
            except (COMError, OSError, LookupError, ValueError):
                ok = False
            emit("", id=command["id"], ok=ok)


def main():
    set_dpi(ctypes.c_void_p(-4))
    parent, profile, url = int(sys.argv[1]), Path(sys.argv[2]), sys.argv[3]
    rect = json.loads(sys.argv[4])
    chrome = chrome_path()
    if not chrome:
        emit("Google Chrome을 찾지 못했습니다. Chrome을 설치해 주세요.", error=True)
        return 3

    profile.mkdir(parents=True, exist_ok=True)
    clip = create_window(
        0, "STATIC", None, WS_CHILD | WS_CLIPCHILDREN | WS_CLIPSIBLINGS,
        0, 0, 0, 0, parent, None, None, None,
    )
    if not clip:
        raise ctypes.WinError(ctypes.get_last_error())

    process = subprocess.Popen(
        [str(chrome), f"--user-data-dir={profile}", "--no-first-run",
         "--no-default-browser-check", "--disable-session-crashed-bubble",
         "--new-window", "--window-position=-32000,-32000", "--window-size=500,500", url],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        creationflags=subprocess.CREATE_NO_WINDOW,
    )
    hwnd = None
    try:
        deadline = time.monotonic() + 25
        while time.monotonic() < deadline and process.poll() is None:
            hwnd = find_chrome_window(process.pid)
            if hwnd:
                break
            time.sleep(0.05)
        if not hwnd:
            raise RuntimeError("Chrome 창을 찾지 못했습니다. 노래방 앱을 모두 닫은 뒤 다시 실행해 주세요.")

        attach_chrome(hwnd, clip)
        layout(clip, hwnd, rect, frame_changed=True)
        emit("Chrome을 연결했습니다. YouTube 로그인은 가운데 브라우저에서 진행하세요.", ready=True)
        run_window(clip, hwnd, process)
    finally:
        if hwnd:
            post_message(hwnd, WM_CLOSE, 0, 0)
        if process.poll() is None:
            try:
                process.wait(timeout=3)
            except subprocess.TimeoutExpired:
                process.terminate()
    return 0


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    try:
        raise SystemExit(main())
    except Exception as error:
        emit(f"Chrome 연결 실패: {error}", error=True)
        raise SystemExit(4)
