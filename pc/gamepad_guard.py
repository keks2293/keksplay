#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
gamepad_guard.py — мост «браузер (WebRTC) -> виртуальный Xbox 360 геймпад» для игрового ПК.

Принимает JSON по ws://127.0.0.1:9000 от host.html и применяет ввод к vgamepad
ТОЛЬКО пока активное окно — окно игры.

Протокол (JSON):
  {"t":"in","b":["A","B","DPAD_UP",...],"a":[lx,ly,rx,ry,lt,rt]}
     b — зажатые кнопки: A B X Y LB RB LS RS BACK DPAD_UP DPAD_DOWN DPAD_LEFT DPAD_RIGHT
         (START / MENU / GUIDE игнорируются всегда, чтобы игру нельзя было закрыть/свернуть)
     a — оси: lx,ly,rx,ry в [-1..1]; lt,rt в [0..1]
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
  * при потере фокуса, обрыве связи или устаревании пакетов > STALE_SEC (0.3 с) —
    все кнопки отпускаются, стики и триггеры уходят в нейтраль;
  * Watchdog: если процесс игры закрылся — нейтраль + (если задан --restart-exe)
    перезапуск игры с задержкой --restart-delay секунд.

Установка:
  pip install vgamepad websockets pywin32 psutil
  (для vgamepad также нужен драйвер ViGEmBus: https://github.com/nefarius/ViGEmBus/releases)

Примеры:
  python gamepad_guard.py --list-windows
  python gamepad_guard.py --game-process eldenring.exe
  python gamepad_guard.py --game-title "Elden Ring" --restart-exe "C:\\Games\\EldenRing\\game.exe"
  python gamepad_guard.py            # без параметров: привязка к окну, активному при запуске
"""

from __future__ import annotations

import argparse
import asyncio
import json
import logging
import subprocess
import sys
import time
from pathlib import Path

# --- порог устаревания ввода: если пакетов нет дольше 300 мс — нейтраль ---
STALE_SEC = 0.3
NEUTRAL_AXES = (0.0, 0.0, 0.0, 0.0, 0.0, 0.0)

log = logging.getLogger("gamepad_guard")

try:
    import psutil
    import win32gui
    import win32process
except Exception as exc:  # pragma: no cover
    print("Не установлены зависимости: pip install vgamepad websockets pywin32 psutil")
    print("Ошибка:", exc)
    sys.exit(1)

try:
    import vgamepad as vg
except Exception as exc:  # pragma: no cover
    print("Не удалось импортировать vgamepad.")
    print("Установите: pip install vgamepad (и драйвер ViGEmBus с https://github.com/nefarius/ViGEmBus/releases)")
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
# Кнопки виртуального геймпада
# ----------------------------------------------------------------------------
_B = vg.XUSB_BUTTON
BTN = {
    "A": _B.XUSB_GAMEPAD_A,
    "B": _B.XUSB_GAMEPAD_B,
    "X": _B.XUSB_GAMEPAD_X,
    "Y": _B.XUSB_GAMEPAD_Y,
    "LB": _B.XUSB_GAMEPAD_LEFT_SHOULDER,
    "RB": _B.XUSB_GAMEPAD_RIGHT_SHOULDER,
    "LS": _B.XUSB_GAMEPAD_LEFT_THUMB,
    "RS": _B.XUSB_GAMEPAD_RIGHT_THUMB,
    "BACK": _B.XUSB_GAMEPAD_BACK,
    "DPAD_UP": _B.XUSB_GAMEPAD_DPAD_UP,
    "DPAD_DOWN": _B.XUSB_GAMEPAD_DPAD_DOWN,
    "DPAD_LEFT": _B.XUSB_GAMEPAD_DPAD_LEFT,
    "DPAD_RIGHT": _B.XUSB_GAMEPAD_DPAD_RIGHT,
}
# Кнопки, которые НИКОГДА не нажимаются (защита от случайного закрытия игры)
BLOCKED = {"START", "MENU", "GUIDE", "XBOX"}

# Кнопки-«тревожные» для переназначения на случай, если игра всё же
# закрывается другой комбинацией: см. BTN выше.

# Триггеры (LT/RT) приходят как оси a[4], a[5].


def clamp(v: float, lo: float, hi: float) -> float:
    return lo if v < lo else hi if v > hi else v


# ----------------------------------------------------------------------------
# Обёртка над vgamepad
# ----------------------------------------------------------------------------
class VirtualPad:
    def __init__(self) -> None:
        try:
            self.gp = vg.VX360Gamepad()
        except Exception as exc:  # драйвер ViGEmBus не установлен и т.п.
            raise RuntimeError(
                "Не удалось создать виртуальный геймпад. "
                "Установлен ли драйвер ViGEmBus? https://github.com/nefarius/ViGEmBus/releases"
            ) from exc
        self.pressed: set[str] = set()
        self.last_axes: tuple[float, ...] = NEUTRAL_AXES

    def write(self, buttons: set[str], axes: tuple[float, ...]) -> bool:
        """Применить состояние. Возвращает True, если что-то изменилось."""
        b = {x for x in buttons if x in BTN}  # заодно отсекает START/MENU/GUIDE
        lx, ly, rx, ry, lt, rt = (clamp(float(v), -1.0, 1.0) for v in axes)
        axes6 = (lx, ly, rx, ry, clamp(lt, 0.0, 1.0), clamp(rt, 0.0, 1.0))

        if b == self.pressed and axes6 == self.last_axes:
            return False

        for name in self.pressed - b:
            self.gp.release_button(BTN[name])
        for name in b - self.pressed:
            self.gp.press_button(BTN[name])
        self.pressed = b

        # vgamepad (ViGEm) принимает ТОЛЬКО int: стики -32768..32767, триггеры 0..255.
        # float из WebRTC-пакетов раньше приводил к TypeError в обработчике и обрыву связи.
        axis = lambda v: int(round(clamp(v, -1.0, 1.0) * 32767))
        self.gp.left_joystick(axis(axes6[0]), axis(axes6[1]))
        self.gp.right_joystick(axis(axes6[2]), axis(axes6[3]))
        self.gp.left_trigger(int(round(axes6[4] * 255)))
        self.gp.right_trigger(int(round(axes6[5] * 255)))
        self.gp.update()
        self.last_axes = axes6
        return True

    def neutral(self) -> bool:
        return self.write(set(), NEUTRAL_AXES)

    @property
    def is_neutral(self) -> bool:
        return not self.pressed and self.last_axes == NEUTRAL_AXES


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
# Сервер: WebSocket -> VirtualPad
# ----------------------------------------------------------------------------
class GuardServer:
    def __init__(self, pad: VirtualPad, target: GameTarget, port: int,
                 chrome_path: str | None = None, screen_title: str = "Screen 1",
                 game_title: str | None = None) -> None:
        self.pad = pad
        self.target = target
        self.port = port
        self.chrome_path = chrome_path
        self.screen_title = screen_title
        self.game_title = game_title
        self.cap_mode: str | None = None   # последний режим захвата после recapture
        self.recapturing = False
        self.active_ws = None
        self.pending_buttons: set[str] = set()
        self.pending_axes: tuple[float, ...] = NEUTRAL_AXES
        self.last_msg = 0.0
        self.last_state_ok: bool | None = None
        self.warned_blocked = False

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

        raw_buttons = msg.get("b")
        if not isinstance(raw_buttons, list):
            raw_buttons = []
        names = {str(x).upper() for x in raw_buttons[:32]}

        if names & BLOCKED and not self.warned_blocked:
            self.warned_blocked = True
            log.info("Заблокирована попытка нажать %s (START/MENU/GUIDE всегда игнорируются)", names & BLOCKED)

        raw_axes = msg.get("a")
        if not isinstance(raw_axes, list) or len(raw_axes) < 6:
            raw_axes = [0.0] * 6
        try:
            axes = tuple(float(raw_axes[i]) for i in range(6))
        except Exception:
            axes = NEUTRAL_AXES

        self.pending_buttons = names
        self.pending_axes = axes  # type: ignore[assignment]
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
                self.pending_buttons = set()
                self.pending_axes = NEUTRAL_AXES
                # сброс кнопок немедленно при обрыве связи
                self.pad.neutral()
                self.last_state_ok = False
                log.info("host.html отключился — геймпад сброшен в нейтраль")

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
                self.pad.write(self.pending_buttons, self.pending_axes)
                ok = True
            else:
                self.pad.neutral()
                ok = False

            if ok != self.last_state_ok:
                self.last_state_ok = ok
                if ok:
                    log.info("Ввод активен")
                elif ws_ok and not fresh:
                    log.info("Ввод устарел (>%.0f мс) — нейтраль", STALE_SEC * 1000)
                elif ws_ok and not focused:
                    log.info("Окно игры не в фокусе — ввод игнорируется (нейтраль)")
                elif not ws_ok:
                    log.info("Нет подключения host.html — нейтраль")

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
                    self.pad.neutral()

            if not running:
                self.pad.neutral()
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
                elif not restart_exe and was_running is False:
                    # предупреждаем один раз (was_running уже False, чтобы не спамить)
                    pass
            await asyncio.sleep(1.0)


# ----------------------------------------------------------------------------
# main
# ----------------------------------------------------------------------------
def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description="WebSocket -> виртуальный Xbox 360 геймпад с защитой ввода")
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
    elif game_process and not game_process.lower().endswith(".exe"):
        # оставляем как есть: сравнение по подстроке
        pass

    target = GameTarget(game_process, game_title, require_focus=not args.no_focus)

    try:
        pad = VirtualPad()
    except RuntimeError as exc:
        log.error("%s", exc)
        return

    server = GuardServer(pad, target, args.port,
                         chrome_path=args.chrome_path, screen_title=args.screen_title,
                         game_title=args.game_title)

    log.info("Запуск: ws://127.0.0.1:%d", args.port)
    log.info("Фильтр ввода: процесс≈%r, заголовок≈%r, требовать фокус=%s",
             target.proc_name or args.game_process, target.title_sub, target.require_focus)
    if not target.is_game_running():
        log.warning("Сейчас процесс игры не найден (Watchdog будет следить за ним)")
    if args.restart_exe:
        log.info("Watchdog: перезапуск %s (задержка %.0f с)", args.restart_exe, args.restart_delay)
    log.info("START/MENU/GUIDE заблокированы. Обрыв связи/потеря фокуса/тишина >300 мс -> нейтраль.")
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
        pad.neutral()


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)-7s %(message)s", datefmt="%H:%M:%S")
    args = build_parser().parse_args()
    try:
        asyncio.run(run(args))
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
