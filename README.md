# Стриминг игры через MoonlightWeb (P2P WebRTC, без белого IP и без туннеля)

> Актуальные заметки по текущей схеме (Moonlight Web Stream + MQTT-мост, очередь, удаление VMware) — в [NOTES.md](NOTES.md). README ниже описывает прежний вариант MoonlightWeb.

Структура репозитория:

```
keksplay/
├─ site/
│  ├─ index.html          ← редирект на entry-ссылку MoonlightWeb (публикуется на Netlify)
│  ├─ legacy.html         ← старый Trystero-клиент с очередью (резерв)
│  ├─ admin.html          ← старая админка (резерв)
│  └─ icon.svg
├─ pc/
│  ├─ host.html           ← старый Trystero-хост (резерв)
│  └─ gamepad_guard.py    ← старый мост ввода SendInput (резерв)
├─ netlify.toml           ← [build] publish = "site"
├─ README.md              ← этот файл (основной способ)
└─ LEGACY.md              ← документация резервного Trystero-варианта
```

## Как это работает

- На игровом ПК установлен **[MoonlightWeb](https://github.com/linckosz/moonlight-web) v0.5.1** (`C:\Program Files\MoonlightWeb`): нативная служба Windows `MoonlightWeb Worker` + `MoonlightWeb.exe`.
- Захват идёт с виртуального дисплея **MoonlightWeb Virtual Display** (240 Гц), кодирование — аппаратное NVENC (HEVC/H.264/AV1), декодирование в браузере — WebCodecs. Видео и ввод передаются WebRTC DataChannel'ами (`webrtc-dc-udp`, при неудаче — `webrtc-dc-tcp`).
- Соединение: браузер открывает entry-ссылку `https://stream.moonlightweb.top/afh0t0246be8kgn90nynfyw8mm` → сервер `stream.moonlightweb.top` только знакомит стороны (SDP/ICE) и выдаёт STUN. Через него видео **не идёт**; TURN-релея у MoonlightWeb нет.
- Порт 80 наружу не нужен. Для связи с rendezvous используется WebRTC-«туннель» (UDP/TCP 3479, пробрасывается на роутере по UPnP), а медиапоток — UDP 48550–48573/3478. Каждое подключение требует PIN.
- **Проверено на этой машине (CGNAT + двойной NAT, публичный IP 90.188.243.179):** клиент с внешней сети (GitHub Actions runner, IP 3.42.157.108) вошёл по PIN, ICE поднялся за ~1 с, выбранная пара — `srflx 90.188.243.179:10296/UDP → prflx 3.42.157.108:59261/UDP`; поток пошёл через `webrtc-dc-udp` без релея. На headless-браузере без HEVC-декодера MoonlightWeb сам переключил кодек на H.264.

## Игровой ПК: запуск и настройка

### Что уже сделано

- Установлен `MoonlightWeb-installer-0.5.1-win-x64.exe` (официальный релиз GitHub, без подписи, устанавливать только из доверенного источника), установлен виртуальный дисплей.
- Остановлены и переведены в ручной запуск конфликтующие службы: `PunktfunkHost`, `ApolloService`; процесс `sunshine.exe` закрыт (они занимают порты 80/443/47990 и виртуальные дисплеи).
- Включён **Internet Access** (админка → Интернет → «Включить доступ из интернета»): получена entry-ссылка, UPnP на роутере открыл 3479 TCP/UDP, публичный IP определяется через STUN `stream.moonlightweb.top:3478`.
- Служба `MoonlightWeb Worker` запущена автоматически (`StartType: Automatic`), `MoonlightWeb.exe` работает в сессии пользователя.

### Команды для проверки/повтора

```powershell
Get-Service MoonlightWeb* | Format-Table Status, StartType, Name
Get-NetTCPConnection -State Listen | Where-Object LocalPort -in 80,443
curl.exe -sk https://localhost/api/internet/status
```

- Локальная страница хоста: **https://localhost/** (админка: **https://localhost/admin**). Сертификат самоподписанный — в браузере один раз принять исключение.
- Если включаете Internet Access из UI: админка → раздел «ИНТЕРНЕТ» → «Включить доступ из интернета». Через API это делается так (заголовок `X-MW-Admin-Key` берётся из `https://localhost/api/admin/token`):

```powershell
$tok = (curl.exe -sk https://localhost/api/admin/token | ConvertFrom-Json).token
# тело: {"internet_access_enabled":true,"auto_ip_detection":true,"consent_message":"..."}
curl.exe -sk -X POST -H "Content-Type: application/json" -H "X-MW-Admin-Key: $tok" --data-binary "@enable_body.json" https://localhost/api/internet/enable
```

### PIN и вход игрока

1. На странице **https://localhost/admin** в блоке «PIN-КОД ДОСТУПА» нажмите «Создать» (или возьмите текущий PIN из `https://localhost/api/auth/status`, поле `pin`).
2. Передайте игроку ссылку `https://keksplay.netlify.app/` и PIN.
3. PIN одноразовый: после успешного входа он автоматически меняется. Для следующего игрока (или повторного входа) создайте новый PIN.

### Настройки MoonlightWeb, которые стоит знать

- **Entry-ссылка** постоянная для этой установки, пока не отключён Internet Access / не сброшен `unique_id`. Текущая: `https://stream.moonlightweb.top/afh0t0246be8kgn90nynfyw8mm`. Она зашита в `site/index.html` (константа `https://stream.moonlightweb.top/afh0t0246be8kgn90nynfyw8mm`, три места: meta refresh, кнопка, `location.replace`). Если ссылка изменилась — замените её в `site/index.html` и запушьте в `main`.
- **Приложения**: по умолчанию доступны «MoonlightWeb Virtual Display» (стрим рабочего стола с виртуального дисплея — в нём можно запустить игру) и «Steam Big Picture». Свои игры/лаунчеры добавляются кнопкой «ДОБАВИТЬ ВРУЧНУЮ» на главной странице хоста.
- **Конфиг**: `%APPDATA%\MoonlightWeb\MoonlightWeb\server.json` (не публиковать: ключи/токены), логи — `%APPDATA%\MoonlightWeb\MoonlightWeb\logs\moonlightweb.log`.
- **Автозапуск**: служба `MoonlightWeb Worker` уже в `Automatic`; после перезагрузки Internet Access и entry-ссылка восстанавливаются сами.

## Игрок

1. Открыть **https://keksplay.netlify.app/** — страница сразу перенаправит на `stream.moonlightweb.top/<id>`.
2. Ввести любое имя сеанса и **PIN**, который показывает хост, нажать «Разблокировать». Первый вход занимает ~15–60 с (загрузка клиента, обмен ключами, обновление страницы).
3. В списке приложений нажать на **MoonlightWeb Virtual Display** (или нужное приложение). Запуск занимает ~5–10 с.
4. Управление: клавиатура и мышь (клик по видео — захват курсора), геймпад; кнопка **Fullscreen**; **SHARE** — ссылка/код для передачи экрана; **STOP STREAMING** — завершить сеанс. В браузере с HEVC-поддержкой используется HEVC, иначе автоматически H.264.

## Если не подключается

| Симптом | Что проверить |
|---|---|
| Страница входа не открывается / «Securing…» зависло | Entry-ссылка видна в `https://localhost/api/internet/status` (`rendezvous.url`, `rendezvous.online=true`); служба `MoonlightWeb Worker` запущена; порт 3479 TCP/UDP проброшен на роутере (UPnP); фаервол разрешает `C:\Program Files\MoonlightWeb\MoonlightWeb.exe` |
| PIN не подходит | PIN одноразовый и меняется после каждого входа — создайте новый в админке |
| Долго грузится после «Разблокировать» | После входа клиент один раз перезагружает страницу и переподключает туннель; через медленный канал это может занять до ~30 с |
| ICE не поднимается / нет видео | MoonlightWeb сам пробует цепочку `webrtc-dc-udp` → `webrtc-dc-tcp`. TURN-релея нет: при симметричном NAT/жёстком фаерволе у провайдера соединение может не установиться — тогда только смена сети/провайдера, проброс портов или возврат к резервному Trystero (`LEGACY.md`) |
| Нет звука | Проверьте, что на хосте выбран вывод звука на виртуальный дисплей/устройство; звук идёт отдельной RTP-дорожкой |
| Пропал звук/картинка после запуска игры | Убедитесь, что игра запущена на виртуальном дисплее `MoonlightWeb Virtual Display` (он основной в системе) |

## Резерв: старый Trystero-клиент

Старый вариант (`pc/host.html`, `pc/gamepad_guard.py`, `site/legacy.html`, `site/admin.html`) оставлен как запасной и описан в **[LEGACY.md](LEGACY.md)**. Ссылка по умолчанию в `pc/host.html` теперь ведёт на `https://keksplay.netlify.app/legacy.html`; Netlify публикует всю папку `site/`.

## Удалено

- `site/pf/` — статический клиент Punktfunk (не используется).
- Временные ветки/воркфлоу CI (`pf-web-server-build`, `mw-remote-test`) удалены; тестовый браузерный прогон выполнялся из отдельной ветки и в `main` не входит.
