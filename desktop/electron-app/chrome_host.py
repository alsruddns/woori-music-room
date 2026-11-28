"""Display an installed Chrome app in a clipped child window of the karaoke app."""
import ctypes
from ctypes import wintypes
import json
import os
from pathlib import Path
from queue import Empty, Full, Queue
import subprocess
import sys
from threading import Event, Lock, Thread
import time
from urllib.parse import urlsplit

import uiautomation as automation
from comtypes import COMError

user32 = ctypes.WinDLL("user32", use_last_error=True)
gdi32 = ctypes.WinDLL("gdi32", use_last_error=True)
kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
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
TOOLBAR_ID = "view_1000"
NAV_BUTTONS = {"back": "view_1001", "forward": "view_1002", "reload": "view_1003"}
VK_LBUTTON = 0x01


def bind(name, result_type, *argument_types, library=user32):
    function = getattr(library, name)
    function.restype = result_type
    function.argtypes = argument_types
    return function


enum_windows = bind("EnumWindows", wintypes.BOOL, EnumWindowsProc, wintypes.LPARAM)
get_class_name = bind("GetClassNameW", ctypes.c_int, wintypes.HWND, wintypes.LPWSTR, ctypes.c_int)
get_window_pid = bind("GetWindowThreadProcessId", wintypes.DWORD, wintypes.HWND, ctypes.POINTER(wintypes.DWORD))
get_window_long = bind("GetWindowLongW", ctypes.c_long, wintypes.HWND, ctypes.c_int)
set_window_long = bind("SetWindowLongW", ctypes.c_long, wintypes.HWND, ctypes.c_int, ctypes.c_long)
set_parent = bind("SetParent", wintypes.HWND, wintypes.HWND, wintypes.HWND)
get_window_rect = bind("GetWindowRect", wintypes.BOOL, wintypes.HWND, ctypes.POINTER(wintypes.RECT))
get_window_text = bind("GetWindowTextW", ctypes.c_int, wintypes.HWND, wintypes.LPWSTR, ctypes.c_int)
is_iconic = bind("IsIconic", wintypes.BOOL, wintypes.HWND)
screen_to_client = bind("ScreenToClient", wintypes.BOOL, wintypes.HWND, ctypes.POINTER(wintypes.POINT))
set_window_region = bind("SetWindowRgn", ctypes.c_int, wintypes.HWND, wintypes.HRGN, wintypes.BOOL)
create_region = bind("CreateRectRgn", wintypes.HRGN, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int, library=gdi32)
delete_object = bind("DeleteObject", wintypes.BOOL, wintypes.HGDIOBJ, library=gdi32)
get_foreground = bind("GetForegroundWindow", wintypes.HWND)
get_cursor = bind("GetCursorPos", wintypes.BOOL, ctypes.POINTER(wintypes.POINT))
window_from_point = bind("WindowFromPoint", wintypes.HWND, wintypes.POINT)
is_child = bind("IsChild", wintypes.BOOL, wintypes.HWND, wintypes.HWND)
mouse_state = bind("GetAsyncKeyState", ctypes.c_short, ctypes.c_int)
get_focus = bind("GetFocus", wintypes.HWND)
set_focus = bind("SetFocus", wintypes.HWND, wintypes.HWND)
attach_input = bind("AttachThreadInput", wintypes.BOOL, wintypes.DWORD, wintypes.DWORD, wintypes.BOOL)
current_thread = bind("GetCurrentThreadId", wintypes.DWORD, library=kernel32)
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


def layout(parent, clip, hwnd, rect, chrome_top, *, show=True, frame_changed=False):
    scale = rect["scale"]
    origin = wintypes.POINT(rect["screenX"], rect["screenY"])
    if not screen_to_client(parent, ctypes.byref(origin)):
        raise ctypes.WinError(ctypes.get_last_error())
    x, y = origin.x + round(rect["x"] * scale), origin.y + round(rect["y"] * scale)
    width, height = max(1, round(rect["width"] * scale)), max(1, round(rect["height"] * scale))
    chrome_height = height + chrome_top
    # DComp can draw past a child container's edge. Clip Chrome's own HWND
    # as well, so toolbar pixels and clicks cannot land above the player.
    region = create_region(0, chrome_top, width, chrome_height)
    if not region:
        raise ctypes.WinError(ctypes.get_last_error())
    if not set_window_region(hwnd, region, show):
        delete_object(region)
        raise ctypes.WinError(ctypes.get_last_error())
    flags = SWP_NOACTIVATE
    if not set_window_pos(hwnd, None, 0, -chrome_top, width, chrome_height, flags | SWP_SHOWWINDOW | (SWP_FRAMECHANGED if frame_changed else 0)):
        raise ctypes.WinError(ctypes.get_last_error())
    if not set_window_pos(clip, None, x, y, width, height, flags | (SWP_SHOWWINDOW if show else 0)):
        raise ctypes.WinError(ctypes.get_last_error())


def toolbar_height(hwnd):
    root = automation.ControlFromHandle(hwnd)
    if root is None:
        return None
    toolbar = root.ToolBarControl(searchDepth=8, AutomationId=TOOLBAR_ID)
    if not toolbar.Exists(0):
        return None
    window = wintypes.RECT()
    if not get_window_rect(hwnd, ctypes.byref(window)):
        return None
    height = toolbar.BoundingRectangle.bottom - window.top
    return height if 20 <= height <= 300 else None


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


def focus_browser(parent, hwnd):
    # The Chrome and Electron UI threads are in different processes. Give
    # Chrome native focus only while the karaoke window is in the foreground.
    if get_foreground() != parent:
        return False
    thread = current_thread()
    browser_thread = get_window_pid(hwnd, None)
    if not attach_input(thread, browser_thread, True):
        return False
    try:
        focused = get_focus()
        if focused != hwnd and (not focused or not is_child(hwnd, focused)):
            set_focus(hwnd)
        focused = get_focus()
        return bool(focused and (focused == hwnd or is_child(hwnd, focused)))
    finally:
        attach_input(thread, browser_thread, False)


def focus_on_click(parent, hwnd, was_down):
    if get_foreground() != parent:
        return False
    down = bool(mouse_state(VK_LBUTTON) & 0x8000)
    if down and not was_down:
        cursor = wintypes.POINT()
        if get_cursor(ctypes.byref(cursor)):
            target = window_from_point(cursor)
            if target and (target == hwnd or is_child(hwnd, target)):
                focus_browser(parent, hwnd)
    return down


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


def invoke_navigation(hwnd, action):
    root = automation.ControlFromHandle(hwnd)
    if root is None:
        return False
    button = root.ButtonControl(searchDepth=9, AutomationId=NAV_BUTTONS[action])
    if not button.Exists(0) or not button.IsEnabled:
        return False
    invoke = button.GetInvokePattern()
    return bool(invoke and invoke.Invoke(waitTime=0))


def start_hidden_chrome(chrome, profile, *args):
    startup = subprocess.STARTUPINFO()
    startup.dwFlags |= subprocess.STARTF_USESHOWWINDOW
    startup.wShowWindow = 0
    return subprocess.Popen(
        [str(chrome), f"--user-data-dir={profile}", "--window-position=-32000,-32000", *args],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        creationflags=subprocess.CREATE_NO_WINDOW, startupinfo=startup,
    )


def monitor_chrome(parent, hwnd, commands, updates, remeasure, stopped):
    # UI Automation can wait for messages from Chrome. Never make those calls
    # on the thread that owns and pumps the native embedding window.
    with automation.UIAutomationInitializerInThread():
        address = None
        previous = None
        caption = None
        next_caption = next_address = next_layout = 0
        attempts = 0
        while not stopped.is_set():
            try:
                command = commands.get(timeout=0.25)
            except Empty:
                command = None
            if command is not None:
                try:
                    ok = invoke_navigation(hwnd, command["action"])
                except (COMError, OSError, LookupError, ValueError):
                    ok = False
                emit("", id=command["id"], ok=ok)
            if is_iconic(parent):
                continue
            now = time.monotonic()
            if remeasure.is_set():
                remeasure.clear()
                attempts = 3
                next_layout = 0
            if attempts and now >= next_layout:
                attempts -= 1
                next_layout = now + 1
                try:
                    top = toolbar_height(hwnd)
                    if top is not None:
                        updates.put(top)
                        attempts = 0
                except (COMError, OSError, LookupError, ValueError):
                    pass
            if now < next_caption:
                continue
            next_caption = now + 1
            title = ctypes.create_unicode_buffer(512)
            get_window_text(hwnd, title, len(title))
            if title.value == caption and now < next_address:
                continue
            caption = title.value
            next_address = now + 8
            try:
                if address is None:
                    address = address_field(hwnd)
                if address is not None:
                    previous = report_page(address, previous)
            except (COMError, OSError, LookupError, ValueError):
                address = None


def run_window(parent, clip, hwnd, process, rect, chrome_top, chrome, profile):
    commands = Queue()
    navigation = Queue(maxsize=4)
    measured = Queue()
    remeasure = Event()
    stopped = Event()
    resize_lock = Lock()
    pending_resize = None

    def read_commands():
        nonlocal pending_resize
        try:
            for line in sys.stdin:
                command = json.loads(line)
                if command["action"] == "resize":
                    with resize_lock:
                        pending_resize = command
                else:
                    commands.put(command)
        finally:
            commands.put({"action": "quit"})

    Thread(target=read_commands, daemon=True).start()
    remeasure.set()
    Thread(target=monitor_chrome, args=(parent, hwnd, navigation, measured, remeasure, stopped), daemon=True).start()
    message = wintypes.MSG()
    next_layout = 0
    mouse_down = False
    pending = {}
    try:
        while process.poll() is None:
            while peek_message(ctypes.byref(message), None, 0, 0, PM_REMOVE):
                translate_message(ctypes.byref(message))
                dispatch_message(ctypes.byref(message))
            mouse_down = focus_on_click(parent, hwnd, mouse_down)
            for command_id, (launch, deadline) in list(pending.items()):
                result = launch.poll()
                if result is None and time.monotonic() < deadline:
                    continue
                if result is None:
                    launch.terminate()
                emit("", id=command_id, ok=result == 0)
                del pending[command_id]
            if time.monotonic() >= next_layout:
                with resize_lock:
                    updated = pending_resize
                    pending_resize = None
                top = chrome_top
                while True:
                    try:
                        top = measured.get_nowait()
                    except Empty:
                        break
                resized = False
                if updated is not None:
                    if updated["scale"] != rect["scale"]:
                        top = round(chrome_top * updated["scale"] / rect["scale"])
                        remeasure.set()
                    keys = ("x", "y", "width", "height", "scale")
                    resized = any(updated[key] != rect[key] for key in keys)
                    rect = updated
                if resized or top != chrome_top:
                    chrome_top = top
                    layout(parent, clip, hwnd, rect, chrome_top)
                next_layout = time.monotonic() + 0.035
            try:
                command = commands.get(timeout=0.01)
            except Empty:
                continue
            if command["action"] == "quit":
                return
            if "id" not in command:
                continue
            try:
                if command["action"] == "navigate":
                    # Chrome's existing profile process handles this URL in its
                    # active tab, without needing keyboard focus or a new window.
                    launch = start_hidden_chrome(chrome, profile, "--same-tab", command["url"])
                    pending[command["id"]] = (launch, time.monotonic() + 3)
                    continue
                navigation.put_nowait(command)
            except (OSError, Full) as error:
                if os.environ.get("WOORI_CHROME_DIAGNOSTICS"):
                    print(error, file=sys.stderr, flush=True)
                emit("", id=command["id"], ok=False)
    finally:
        stopped.set()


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

    process = start_hidden_chrome(
        chrome, profile, "--no-first-run", "--no-default-browser-check",
        "--disable-session-crashed-bubble", "--new-window", "--window-size=500,500", url,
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
        chrome_top = round(88 * rect["scale"])
        layout(parent, clip, hwnd, rect, chrome_top, show=False, frame_changed=True)
        layout(parent, clip, hwnd, rect, chrome_top)
        emit("Chrome을 연결했습니다. YouTube 로그인은 가운데 브라우저에서 진행하세요.", ready=True, pid=process.pid)
        run_window(parent, clip, hwnd, process, rect, chrome_top, chrome, profile)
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
