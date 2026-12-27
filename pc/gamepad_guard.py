#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
gamepad_guard.py — мост «браузер (WebRTC) -> клавиатура и мышь Windows» для игрового ПК.

Имя файла историческое: виртуальный геймпад (vgamepad / ViGEmBus) больше НЕ используется.
Ввод игрока подаётся в игру как есть, через Win32 SendInput:
  * клавиши — физическими скан-кодами (не зависят от раскладки ПК);
  * мышь — относительным смещением (обзор), кнопками и колесом.

Принимает JSON по ws://127.0.0.1:9000 от host.html и применяет ввод
ТОЛЬКО пока активное окно — окно игры.

Протокол (JSON):
  {"t":"in","k":["KeyW","Space",...],"mb":["L","R","M","X1","X2"],
   "mdx":<px>,"mdy":<px>,"w":<колесо, +вверх/-вниз>}
     k  — зажатые клавиши (KeyboardEvent.code); неизвестные/запрещённые отбрасываются
     mb — зажатые кнопки мыши: L (левая), R (правая), M (средняя), X1/X2 (боковые)
     mdx/mdy — относительное смещение мыши с прошлого пакета (накапливается)
     w  — колесо мыши в «щелчках» (1 = один щелчок вверх)
  {"t":"ping"} — проверка связи (ответ: {"t":"pong"})
  {"t":"recapture","mode":"window"|"screen","title":"..."}
     — перезапуск Chrome на игровом ПК с выбранным источником захвата
       (окно игры <-> весь экран). title — заголовок окна для mode=window
       (если не задан, берётся --game-title; для screen — --screen-title).
       Ответы: {"t":"recapture-done","mode":...} / {"t":"recapture-error","msg":...}
  При подключении host.html guard присылает: {"t":"info","capMode":null|"window"|"screen"}
     — последний режим захвата (после recapture; null — ещё не переключали).

Защита:
  * ввод применяется только когда окно игры на переднем плане (--no-focus отключает проверку);
  * Alt, Ctrl, Win, CapsLock и любые неизвестные клавиши НЕ передаются — сочетания
    вроде Alt+F4 / Ctrl+W / Win+L из браузера игру не закроют;
  * при потере фокуса, обрыве связи или устаревании пакетов > STALE_SEC (0.3 с) —
    все зажатые клавиши и кнопки мыши отпускаются, накопленное движение мыши сбрасывается;
  * Watchdog: если процесс игры закрылся — ввод отпускается + (если задан --restart-exe)
    перезапуск игры с задержкой --restart-delay секунд.

Установка:
  pip install websockets pywin32 psutil
  (драйвер ViGEmBus и пакет vgamepad больше не нужны)

Примеры:
  python gamepad_guard.py --list-windows
  python gamepad_guard.py --game-process eldenring.exe
  python gamepad_guard.py --game-title "Elden Ring" --restart-exe "C:\\Games\\EldenRing\\game.exe"
  python gamepad_guard.py            # без параметров: привязка к окну, активному при запуске
"""

from __future__ import annotations

import argparse
import asyncio
import ctypes
from ctypes import wintypes
import json
import logging
import subprocess
import sys
import time
from pathlib import Path

# --- порог устаревания ввода: если пакетов нет дольше 300 мс — всё отпускаем ---
STALE_SEC = 0.3

log = logging.getLogger("gamepad_guard")

try:
    import psutil
    import win32gui
    import win32process
except Exception as exc:  # pragma: no cover
    print("Не установлены зависимости: pip install websockets pywin32 psutil")
    print("Ошибка:", exc)
    sys.exit(1)

try:
    import websockets
    from websockets.exceptions import ConnectionClosed

    try:
        from websockets.asyncio.server import serve as ws_serve  # websockets >= 13
    except Exception:  # старые версии websockets
        from websockets import serve as ws_serve
except Exception as exc:  # pragma: no cover
    print("Не установлена библиотека websockets: pip install websockets")
    print("Ошибка:", exc)
    sys.exit(1)


# ----------------------------------------------------------------------------
# Win32 SendInput: клавиатура (скан-коды) и мышь
# ----------------------------------------------------------------------------
user32 = ctypes.WinDLL("user32", use_last_error=True)
ULONG_PTR = ctypes.c_size_t

INPUT_MOUSE = 0
INPUT_KEYBOARD = 1

KEYEVENTF_KEYUP = 0x0002
KEYEVENTF_EXTENDEDKEY = 0x0001
KEYEVENTF_SCANCODE = 0x0008

MOUSEEVENTF_MOVE = 0x0001
MOUSEEVENTF_LEFTDOWN = 0x0002
MOUSEEVENTF_LEFTUP = 0x0004
MOUSEEVENTF_RIGHTDOWN = 0x0008
MOUSEEVENTF_RIGHTUP = 0x0010
MOUSEEVENTF_MIDDLEDOWN = 0x0020
MOUSEEVENTF_MIDDLEUP = 0x0040
MOUSEEVENTF_XDOWN = 0x0080
MOUSEEVENTF_XUP = 0x0100
MOUSEEVENTF_WHEEL = 0x0800
MOUSEEVENTF_NOCOALESCE = 0x2000   # не склеивать относительные перемещения
XBUTTON1 = 0x0001
XBUTTON2 = 0x0002
WHEEL_DELTA = 120


class MOUSEINPUT(ctypes.Structure):
    _fields_ = [
        ("dx", wintypes.LONG),
        ("dy", wintypes.LONG),
        ("mouseData", wintypes.DWORD),
        ("dwFlags", wintypes.DWORD),
        ("time", wintypes.DWORD),
        ("dwExtraInfo", ULONG_PTR),
    ]


class KEYBDINPUT(ctypes.Structure):
    _fields_ = [
        ("wVk", wintypes.WORD),
        ("wScan", wintypes.WORD),
        ("dwFlags", wintypes.DWORD),
        ("time", wintypes.DWORD),
        ("dwExtraInfo", ULONG_PTR),
    ]


class HARDWAREINPUT(ctypes.Structure):
    _fields_ = [
        ("uMsg", wintypes.DWORD),
        ("wParamL", wintypes.WORD),
        ("wParamH", wintypes.WORD),
    ]


class _INPUTUNION(ctypes.Union):
    _fields_ = [("mi", MOUSEINPUT), ("ki", KEYBDINPUT), ("hi", HARDWAREINPUT)]


class INPUT(ctypes.Structure):
    _fields_ = [("type", wintypes.DWORD), ("union", _INPUTUNION)]


user32.SendInput.argtypes = [wintypes.UINT, ctypes.POINTER(INPUT), ctypes.c_int]
user32.SendInput.restype = wintypes.UINT


# Физические скан-коды (set 1), соответствующие KeyboardEvent.code.
# Раскладка на игровом ПК не важна: KeyW — всегда физическая клавиша W/Ц.
def _build_key_scan() -> dict[str, tuple[int, bool]]:
    table: dict[str, tuple[int, bool]] = {}
    letters = "QWERTYUIOPASDFGHJKLZXCVBNM"
    letter_scans = [
        0x10, 0x11, 0x12, 0x13, 0x14, 0x15, 0x16, 0x17, 0x18, 0x19,
        0x1E, 0x1F, 0x20, 0x21, 0x22, 0x23, 0x24, 0x25, 0x26,
        0x2C, 0x2D, 0x2E, 0x2F, 0x30, 0x31, 0x32,
    ]
    for ch, sc in zip(letters, letter_scans):
        table["Key" + ch] = (sc, False)
    for i, sc in enumerate(range(0x02, 0x0C)):
        table["Digit" + "1234567890"[i]] = (sc, False)
    table.update({
        "Minus": (0x0C, False), "Equal": (0x0D, False),
        "Backspace": (0x0E, False), "Tab": (0x0F, False),
        "BracketLeft": (0x1A, False), "BracketRight": (0x1B, False),
        "Enter": (0x1C, False),
        "Semicolon": (0x27, False), "Quote": (0x28, False), "Backquote": (0x29, False),
        "ShiftLeft": (0x2A, False), "Backslash": (0x2B, False),
        "Comma": (0x33, False), "Period": (0x34, False), "Slash": (0x35, False),
        "ShiftRight": (0x36, False),
        "Space": (0x39, False),
        "Escape": (0x01, False),
        "ArrowUp": (0x48, True), "ArrowDown": (0x50, True),
        "ArrowLeft": (0x4B, True), "ArrowRight": (0x4D, True),
    })
    for i in range(12):
        # F1..F10: 0x3B..0x44, F11: 0x57, F12: 0x58
        table["F%d" % (i + 1)] = (0x3B + i if i < 10 else (0x57 if i == 10 else 0x58), False)
    return table


KEY_SCAN: dict[str, tuple[int, bool]] = _build_key_scan()

# Кнопка мыши -> (флаг нажатия, флаг отпускания, XBUTTON для боковых)
MOUSE_BTN: dict[str, tuple[int, int, int]] = {
    "L": (MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP, 0),
    "R": (MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP, 0),
    "M": (MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP, 0),
    "X1": (MOUSEEVENTF_XDOWN, MOUSEEVENTF_XUP, XBUTTON1),
    "X2": (MOUSEEVENTF_XDOWN, MOUSEEVENTF_XUP, XBUTTON2),
}


def _key_input(scan: int, extended: bool, up: bool) -> INPUT:
    inp = INPUT()
    inp.type = INPUT_KEYBOARD
    flags = KEYEVENTF_SCANCODE
    if extended:
        flags |= KEYEVENTF_EXTENDEDKEY
    if up:
        flags |= KEYEVENTF_KEYUP
    inp.union.ki = KEYBDINPUT(0, scan, flags, 0, 0)
    return inp


def _mouse_input(dx: int = 0, dy: int = 0, flags: int = 0, data: int = 0) -> INPUT:
    inp = INPUT()
    inp.type = INPUT_MOUSE
    inp.union.mi = MOUSEINPUT(dx, dy, data & 0xFFFFFFFF, flags, 0, 0)
    return inp


# ----------------------------------------------------------------------------
# Обёртка над SendInput: применяет состояние «зажатые клавиши/кнопки + дельты»
# ----------------------------------------------------------------------------
class InputInjector:
    """Подаёт клавиатуру и мышь в активное окно через Win32 SendInput."""

    def __init__(self) -> None:
        self.keys: set[str] = set()
        self.buttons: set[str] = set()
        self._last_send_warn = 0.0
        self._warned_denied = False

    def _send(self, inputs: list[INPUT]) -> None:
        if not inputs:
            return
        arr = (INPUT * len(inputs))(*inputs)
        sent = user32.SendInput(len(inputs), arr, ctypes.sizeof(INPUT))
        if sent != len(inputs):
            err = ctypes.get_last_error()
            now = time.monotonic()
            if not self._warned_denied or now - self._last_send_warn > 10.0:
                self._warned_denied = True
                self._last_send_warn = now
                log.warning(
                    "SendInput: отправлено %d из %d (ошибка %s). "
                    "Если игра запущена от администратора — запустите guard тоже от администратора.",
                    sent, len(inputs), err,
                )

    def apply(self, keys: set[str], buttons: set[str], dx: float, dy: float, wheel: float) -> bool:
        """Применить состояние. Возвращает True, если что-то изменилось."""
        keys = {k for k in keys if k in KEY_SCAN}
        buttons = {b for b in buttons if b in MOUSE_BTN}
        changed = False

        key_inputs: list[INPUT] = []
        for name in sorted(self.keys - keys):
            scan, ext = KEY_SCAN[name]
            key_inputs.append(_key_input(scan, ext, True))
            changed = True
        for name in sorted(keys - self.keys):
            scan, ext = KEY_SCAN[name]
            key_inputs.append(_key_input(scan, ext, False))
            changed = True
        self._send(key_inputs)
        self.keys = keys

        btn_inputs: list[INPUT] = []
        for name in sorted(self.buttons - buttons):
            _d, up, xb = MOUSE_BTN[name]
            btn_inputs.append(_mouse_input(0, 0, up, xb))
            changed = True
        for name in sorted(buttons - self.buttons):
            down, _u, xb = MOUSE_BTN[name]
            btn_inputs.append(_mouse_input(0, 0, down, xb))
            changed = True
        self._send(btn_inputs)
        self.buttons = buttons

        mdx, mdy = int(round(dx)), int(round(dy))
        if mdx or mdy:
            self._send([_mouse_input(mdx, mdy, MOUSEEVENTF_MOVE | MOUSEEVENTF_NOCOALESCE)])
            changed = True

        notches = int(round(wheel))
        if notches:
            notches = max(-10, min(10, notches))
            self._send([_mouse_input(0, 0, MOUSEEVENTF_WHEEL, notches * WHEEL_DELTA)])
            changed = True

        return changed

    def release_all(self) -> bool:
        """Отпустить все зажатые клавиши и кнопки мыши (движение не шлём)."""
        inputs: list[INPUT] = []
        for name in sorted(self.keys):
            scan, ext = KEY_SCAN.get(name, (0, False))
            if scan:
                inputs.append(_key_input(scan, ext, True))
        for name in sorted(self.buttons):
            spec = MOUSE_BTN.get(name)
            if spec:
                inputs.append(_mouse_input(0, 0, spec[1], spec[2]))
        was_pressed = bool(inputs)
        self._send(inputs)
        self.keys.clear()
        self.buttons.clear()
        return was_pressed


# ----------------------------------------------------------------------------
# Окна / процессы
# ----------------------------------------------------------------------------
def process_name(pid: int) -> str:
    try:
        return psutil.Process(pid).name() or ""
    except Exception:
        return ""


def foreground_info() -> dict:
    try:
        hwnd = win32gui.GetForegroundWindow()
        title = win32gui.GetWindowText(hwnd) or ""
        _tid, pid = win32process.GetWindowThreadProcessId(hwnd)
        return {"hwnd": hwnd, "title": title, "pid": pid, "name": process_name(pid)}
    except Exception:
        return {"hwnd": 0, "title": "", "pid": 0, "name": ""}


def list_windows() -> None:
    rows: list[tuple[int, str, str, str]] = []

    def _cb(hwnd, _extra):
        if not win32gui.IsWindowVisible(hwnd):
            return True
        title = win32gui.GetWindowText(hwnd) or ""
        if not title.strip():
            return True
        try:
            _tid, pid = win32process.GetWindowThreadProcessId(hwnd)
        except Exception:
            pid = 0
        rows.append((pid, process_name(pid), title, hex(hwnd)))
        return True

    win32gui.EnumWindows(_cb, None)
    print(f"{'PID':>7}  {'ПРОЦЕСС':<28} ЗАГОЛОВОК ОКНА")
    for pid, name, title, hwnd in sorted(rows):
        print(f"{pid:>7}  {name:<28} {title}  [{hwnd}]")
    print("\nСкопируйте имя процесса (например, game.exe) в --game-process или часть заголовка в --game-title.")


class GameTarget:
    """Определяет, какое окно считается «окном игры», и запущен ли процесс игры."""

    def __init__(self, game_process: str | None, game_title: str | None, require_focus: bool) -> None:
        self.proc_name: str | None = (game_process or "").strip().lower() or None
        self.title_sub: str | None = (game_title or "").strip() or None
        self.require_focus = require_focus

    def is_focused(self) -> bool:
        if not self.require_focus:
            return True
        fg = foreground_info()
        if self.proc_name and self.proc_name not in fg["name"].lower():
            return False
        if self.title_sub and self.title_sub.lower() not in fg["title"].lower():
            return False
        # если не задано ничего — не считаем окно игровым
        return bool(self.proc_name or self.title_sub)

    def is_game_running(self) -> bool:
        if not self.proc_name:
            # без имени процесса считаем игру запущенной (watchdog перезапуска не будет)
            return True
        needle = self.proc_name
        for p in psutil.process_iter(["name"]):
            try:
                name = (p.info.get("name") or "").lower()
            except Exception:
                continue
            if needle in name:
                return True
        return False


# ----------------------------------------------------------------------------
# Сервер: WebSocket -> InputInjector
# ----------------------------------------------------------------------------
def _clamp_num(value, limit: float) -> float:
    try:
        n = float(value)
    except Exception:
        return 0.0
    if n != n or n in (float("inf"), float("-inf")):
        return 0.0
    return max(-limit, min(limit, n))


class GuardServer:
    def __init__(self, injector: InputInjector, target: GameTarget, port: int,
                 chrome_path: str | None = None, screen_title: str = "Screen 1",
                 game_title: str | None = None) -> None:
        self.injector = injector
        self.target = target
        self.port = port
        self.chrome_path = chrome_path
        self.screen_title = screen_title
        self.game_title = game_title
        self.cap_mode: str | None = None   # последний режим захвата после recapture
        self.recapturing = False
        self.active_ws = None
        self.pending_keys: set[str] = set()
        self.pending_mouse: set[str] = set()
        self.pending_dx = 0.0
        self.pending_dy = 0.0
        self.pending_wheel = 0.0
        self.last_msg = 0.0
        self.last_state_ok: bool | None = None

    # --- входящие сообщения ------------------------------------------------
    async def _send(self, ws, obj: dict) -> None:
        try:
            await ws.send(json.dumps(obj))
        except Exception:
            pass

    async def _handle(self, raw: str | bytes, ws=None) -> None:
        if isinstance(raw, (bytes, bytearray)):
            raw = raw.decode("utf-8", "replace")
        try:
            msg = json.loads(raw)
        except Exception:
            return
        if not isinstance(msg, dict):
            return
        t = msg.get("t")
        if t == "ping":
            return
        if t == "recapture":
            if self.recapturing:
                await self._send(ws, {"t": "recapture-error", "msg": "перезапуск Chrome уже идёт"})
                return
            self.recapturing = True
            asyncio.create_task(self._recapture_bg(msg, ws))
            return
        if t != "in":
            return

        raw_keys = msg.get("k")
        if not isinstance(raw_keys, list):
            raw_keys = []
        keys: set[str] = set()
        for x in raw_keys[:32]:
            name = str(x)
            if name in KEY_SCAN:
                keys.add(name)

        raw_mb = msg.get("mb")
        if not isinstance(raw_mb, list):
            raw_mb = []
        buttons = {str(x) for x in raw_mb[:5] if str(x) in MOUSE_BTN}

        dx = _clamp_num(msg.get("mdx"), 1000.0)
        dy = _clamp_num(msg.get("mdy"), 1000.0)
        wheel = _clamp_num(msg.get("w"), 10.0)

        self.pending_keys = keys
        self.pending_mouse = buttons
        # движение мыши копится между тиками apply_loop (60 Гц), чтобы не терять мелкие сдвиги
        self.pending_dx = max(-4000.0, min(4000.0, self.pending_dx + dx))
        self.pending_dy = max(-4000.0, min(4000.0, self.pending_dy + dy))
        self.pending_wheel = max(-20.0, min(20.0, self.pending_wheel + wheel))
        self.last_msg = time.monotonic()

    # --- websocket handler -------------------------------------------------
    async def handler(self, ws, path=None) -> None:  # совместимо со старым и новым API
        old = self.active_ws
        self.active_ws = ws
        self.last_msg = 0.0
        log.info("host.html подключился (%s)", getattr(ws, "remote_address", "?"))
        await self._send(ws, {"t": "info", "capMode": self.cap_mode})

        if old is not None and old is not ws:
            try:
                await old.close(4000, "replaced")
            except Exception:
                pass

        try:
            async for raw in ws:
                if self.active_ws is ws:
                    await self._handle(raw, ws)
        except ConnectionClosed:
            pass
        except Exception as exc:  # noqa: BLE001
            log.warning("Ошибка соединения: %s", exc)
        finally:
            if self.active_ws is ws:
                self.active_ws = None
                self.last_msg = 0.0
                self.pending_keys = set()
                self.pending_mouse = set()
                self.pending_dx = self.pending_dy = self.pending_wheel = 0.0
                # отпускаем всё немедленно при обрыве связи
                self.injector.release_all()
                self.last_state_ok = False
                log.info("host.html отключился — клавиши и мышь отпущены")

    # --- перезапуск Chrome с другим источником захвата ----------------------
    def _find_host_chrome(self):
        """Ищет браузерный процесс Chrome с host.html в командной строке."""
        try:
            for p in psutil.process_iter(["pid", "name", "cmdline"]):
                try:
                    name = (p.info.get("name") or "").lower()
                    cmd = p.info.get("cmdline") or []
                    if "chrome" in name and any("host.html" in str(c) for c in cmd):
                        return p
                except Exception:
                    continue
        except Exception:
            pass
        return None

    async def _recapture_bg(self, msg: dict, ws) -> None:
        try:
            await self._recapture(msg, ws)
        finally:
            self.recapturing = False

    async def _recapture(self, msg: dict, ws) -> None:
        mode = str(msg.get("mode") or "").lower()
        if mode not in ("window", "screen"):
            await self._send(ws, {"t": "recapture-error", "msg": "mode должен быть window или screen"})
            return
        title = str(msg.get("title") or "").strip()
        if mode == "screen":
            title = self.screen_title
        elif not title:
            title = self.game_title or ""
        if not title:
            await self._send(ws, {"t": "recapture-error", "msg": "нет заголовка окна (задайте --game-title или title в команде)"})
            return

        proc = self._find_host_chrome()
        if proc is None:
            await self._send(ws, {"t": "recapture-error", "msg": "не найден процесс Chrome с host.html"})
            return
        try:
            cmdline = proc.cmdline()
        except Exception as exc:
            await self._send(ws, {"t": "recapture-error", "msg": f"не удалось прочитать командную строку: {exc}"})
            return
        if not cmdline:
            await self._send(ws, {"t": "recapture-error", "msg": "пустая командная строка Chrome"})
            return

        exe = self.chrome_path or cmdline[0]
        flag = "--auto-select-desktop-capture-source"
        new_args: list[str] = []
        replaced = False
        for a in cmdline[1:]:
            if a.startswith(flag + "="):
                new_args.append(f"{flag}={title}")
                replaced = True
            else:
                new_args.append(a)
        if not replaced:
            new_args = [f"{flag}={title}", *cmdline[1:]]

        self.cap_mode = mode
        log.info("recapture: режим=%s, источник=%r — перезапускаю Chrome (PID %s)", mode, title, proc.pid)
        await self._send(ws, {"t": "recapture-done", "mode": mode})
        await asyncio.sleep(0.2)  # даём host.html получить ответ до смерти Chrome
        try:
            proc.kill()
            proc.wait(timeout=5)
        except Exception:
            pass
        await asyncio.sleep(1.0)  # ждём освобождения блокировки профиля
        try:
            subprocess.Popen([exe, *new_args], close_fds=True)
            log.info("recapture: Chrome перезапущен с источником %r", title)
        except Exception as exc:
            log.error("recapture: не удалось запустить Chrome: %s", exc)

    # --- цикл применения ввода (60 Гц) -------------------------------------
    async def apply_loop(self) -> None:
        focused = False
        next_focus_check = 0.0
        while True:
            now = time.monotonic()
            # проверка активного окна не чаще 10 раз/с (psutil+win32 дороговаты для 60 Гц)
            if now >= next_focus_check:
                focused = self.target.is_focused()
                next_focus_check = now + 0.1
            ws_ok = self.active_ws is not None
            fresh = ws_ok and (now - self.last_msg) <= STALE_SEC

            if fresh and focused:
                self.injector.apply(
                    self.pending_keys, self.pending_mouse,
                    self.pending_dx, self.pending_dy, self.pending_wheel,
                )
                self.pending_dx = self.pending_dy = self.pending_wheel = 0.0
                ok = True
            else:
                # движение мыши и колесо, накопленные без фокуса/связи, не применяем
                self.pending_dx = self.pending_dy = self.pending_wheel = 0.0
                if not fresh:
                    self.pending_keys = set()
                    self.pending_mouse = set()
                self.injector.release_all()
                ok = False

            if ok != self.last_state_ok:
                self.last_state_ok = ok
                if ok:
                    log.info("Ввод активен")
                elif ws_ok and not fresh:
                    log.info("Ввод устарел (>%.0f мс) — клавиши и мышь отпущены", STALE_SEC * 1000)
                elif ws_ok and not focused:
                    log.info("Окно игры не в фокусе — ввод игнорируется (всё отпущено)")
                elif not ws_ok:
                    log.info("Нет подключения host.html — ввод отпущен")

            await asyncio.sleep(1 / 60)

    # --- watchdog игры ------------------------------------------------------
    async def watchdog(
        self,
        restart_exe: str | None,
        restart_args: list[str],
        restart_delay: float,
    ) -> None:
        was_running: bool | None = None
        next_restart = 0.0
        while True:
            running = self.target.is_game_running()
            if running != was_running:
                was_running = running
                if running:
                    log.info("Игра запущена")
                else:
                    log.warning("Процесс игры не найден")
                    self.injector.release_all()

            if not running:
                self.injector.release_all()
                now = time.monotonic()
                if restart_exe and now >= next_restart:
                    next_restart = now + max(1.0, restart_delay)
                    try:
                        cwd = str(Path(restart_exe).resolve().parent)
                        cmd = [restart_exe, *restart_args]
                        subprocess.Popen(cmd, cwd=cwd, close_fds=True)
                        log.warning("Watchdog: перезапуск игры: %s", " ".join(cmd))
                    except Exception as exc:  # noqa: BLE001
                        log.error("Watchdog: не удалось перезапустить игру: %s", exc)
            await asyncio.sleep(1.0)


# ----------------------------------------------------------------------------
# main
# ----------------------------------------------------------------------------
def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        description="WebSocket -> клавиатура и мышь Windows (SendInput) с защитой ввода"
    )
    p.add_argument("--port", type=int, default=9000, help="порт WebSocket (по умолчанию 9000; слушает только 127.0.0.1)")
    p.add_argument("--game-process", default=None, help="имя/часть имени процесса игры, напр. eldenring.exe")
    p.add_argument("--game-title", default=None, help="часть заголовка окна игры, напр. \"Elden Ring\"")
    p.add_argument("--no-focus", action="store_true", help="не требовать, чтобы окно игры было на переднем плане")
    p.add_argument("--restart-exe", default=None, help="путь к exe игры для перезапуска Watchdog'ом")
    p.add_argument("--restart-arg", action="append", default=[], help="аргумент для перезапуска (можно повторять)")
    p.add_argument("--restart-delay", type=float, default=5.0, help="пауза между перезапусками, сек (по умолчанию 5)")
    p.add_argument("--chrome-path", default=None, help="путь к chrome.exe для перезапуска при смене источника захвата (по умолчанию берётся из командной строки найденного процесса)")
    p.add_argument("--screen-title", default="Screen 1", help="заголовок источника «весь экран» для режима recapture=screen (по умолчанию Screen 1; сверьтесь с диалогом захвата Chrome)")
    p.add_argument("--list-windows", action="store_true", help="показать видимые окна (PID, процесс, заголовок) и выйти")
    return p


async def run(args: argparse.Namespace) -> None:
    if args.list_windows:
        list_windows()
        return

    game_process = args.game_process
    game_title = args.game_title

    if not game_process and not game_title:
        fg = foreground_info()
        if fg["name"]:
            game_process = fg["name"]
            log.warning(
                "Не заданы --game-process/--game-title. Привязываюсь к окну, активному сейчас: «%s» (%s, PID %s). "
                "Если это не игра — запустите скрипт, переключившись на окно игры, или укажите параметры явно.",
                fg["title"], fg["name"], fg["pid"],
            )
        else:
            log.error("Не удалось определить активное окно. Укажите --game-process или --game-title (см. --list-windows).")
            return

    target = GameTarget(game_process, game_title, require_focus=not args.no_focus)
    injector = InputInjector()

    server = GuardServer(injector, target, args.port,
                         chrome_path=args.chrome_path, screen_title=args.screen_title,
                         game_title=args.game_title)

    log.info("Запуск: ws://127.0.0.1:%d", args.port)
    log.info("Фильтр ввода: процесс≈%r, заголовок≈%r, требовать фокус=%s",
             target.proc_name or args.game_process, target.title_sub, target.require_focus)
    if not target.is_game_running():
        log.warning("Сейчас процесс игры не найден (Watchdog будет следить за ним)")
    if args.restart_exe:
        log.info("Watchdog: перезапуск %s (задержка %.0f с)", args.restart_exe, args.restart_delay)
    log.info("Ввод: клавиатура (скан-коды) + мышь (SendInput), без эмуляции геймпада. "
             "Alt/Ctrl/Win/неизвестные клавиши не передаются.")
    log.info("Обрыв связи/потеря фокуса/тишина >300 мс -> клавиши и кнопки мыши отпускаются.")
    log.info("Смена источника захвата (recapture): экран=%r, chrome=%s",
             args.screen_title, args.chrome_path or "авто (из командной строки процесса)")

    tasks = [
        asyncio.create_task(server.apply_loop()),
        asyncio.create_task(server.watchdog(args.restart_exe, args.restart_arg, args.restart_delay)),
    ]
    try:
        async with ws_serve(server.handler, "127.0.0.1", args.port, max_size=8192, ping_interval=20, ping_timeout=20):
            log.info("Ожидаю подключение host.html (Ctrl+C — выход)")
            await asyncio.Future()
    finally:
        for t in tasks:
            t.cancel()
        injector.release_all()


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)-7s %(message)s", datefmt="%H:%M:%S")
    args = build_parser().parse_args()
    try:
        asyncio.run(run(args))
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
