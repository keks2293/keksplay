/* Очередь Moonlight Web Stream поверх MQTT-моста (без туннеля). */
(function () {
  "use strict";

  var HOST_ID = 1317501;
  var APP_ID = 440826791;
  var KEY = "mwsClientId";
  var PUB_KEY = "mwsPublicId";
  var NAME_KEY = "mwsPlayerName";
  var TURN_KEY = "mwsTurnSeconds";
  var TURN_OPTIONS = [300, 600, 900];
  var TOPIC_BASE = window.__MWS_MQTT_TOPIC_BASE__ || "keksplay/mws/afh0t0246be8kgn90nynfyw8mm";
  var TOPIC_QUEUE = TOPIC_BASE + "/queue";
  var OFFLINE_PREFIX = "Нет связи с ПК";
  var OFFLINE_TEXT = OFFLINE_PREFIX + ". Проверьте, запущен ли мост (pc/start-bridge.cmd).";

  function randomHex(bytes) {
    var a = new Uint8Array(bytes);
    if (window.crypto && crypto.getRandomValues) crypto.getRandomValues(a);
    else for (var i = 0; i < a.length; i++) a[i] = Math.floor(Math.random() * 256);
    return Array.from(a, function (b) { return b.toString(16).padStart(2, "0"); }).join("");
  }

  var id = localStorage.getItem(KEY);
  if (!id) {
    id = "p-" + randomHex(6);
    localStorage.setItem(KEY, id);
  }

  // Публичный анонимный id для снимка очереди (не совпадает с id и не даёт прав).
  var pub = localStorage.getItem(PUB_KEY);
  if (!pub) {
    pub = "a-" + randomHex(6);
    try { localStorage.setItem(PUB_KEY, pub); } catch (e) {}
  }

  var $ = function (el) { return document.getElementById(el); };
  var launching = false;
  var probeBusy = false;
  var joining = false;
  var syncing = false;
  var lastSyncAt = 0;
  var snapshot = null;
  var personal = null;
  var startedAt = Date.now();
  var offlineShown = false;
  var selectedTurnSeconds = 600;
  var durationBtns = document.querySelectorAll(".dur-btn");

  try {
    var savedTurn = Number(localStorage.getItem(TURN_KEY));
    if (TURN_OPTIONS.indexOf(savedTurn) >= 0) selectedTurnSeconds = savedTurn;
  } catch (e) {}

  function saveTurnSeconds(seconds) {
    var n = Number(seconds);
    if (TURN_OPTIONS.indexOf(n) < 0) return;
    selectedTurnSeconds = n;
    try { localStorage.setItem(TURN_KEY, String(n)); } catch (e) {}
  }

  function renderDuration(locked) {
    Array.prototype.forEach.call(durationBtns, function (btn) {
      var active = Number(btn.getAttribute("data-seconds")) === selectedTurnSeconds;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-pressed", active ? "true" : "false");
      btn.disabled = !!locked;
    });
    $("turnHint").textContent = selectedTurnSeconds / 60 + " мин";
  }

  function getPlayerName() {
    return String($("nameInput").value || "").replace(/\s+/g, " ").trim().slice(0, 24);
  }

  try {
    var savedName = localStorage.getItem(NAME_KEY);
    if (savedName) $("nameInput").value = savedName;
  } catch (e) {}

  function api(path, method, body) {
    return fetch("/api/queue/" + path, {
      method: method || "GET",
      headers: body ? { "Content-Type": "application/json" } : {},
      body: body ? JSON.stringify(body) : undefined,
    }).then(function (r) {
      return r.json().then(function (j) { return { status: r.status, data: j }; });
    });
  }

  function fmt(sec) {
    sec = Math.max(0, Math.floor(sec || 0));
    var m = Math.floor(sec / 60);
    var s = sec % 60;
    return String(m).padStart(2, "0") + ":" + String(s).padStart(2, "0");
  }

  function short(value) {
    return value && value.length > 12 ? value.slice(0, 10) + "…" : (value || "—");
  }

  function serverNow() {
    if (!snapshot) return 0;
    return snapshot.now + (Date.now() - snapshot.receivedAt);
  }

  function snapshotFresh() {
    return !!(snapshot && serverNow() <= snapshot.expiresAt);
  }

  function showConnectionError() {
    var cur = $("netErr").textContent;
    if (!cur || cur.indexOf(OFFLINE_PREFIX) === 0) $("netErr").textContent = OFFLINE_TEXT;
  }

  function clearConnectionError() {
    if ($("netErr").textContent.indexOf(OFFLINE_PREFIX) === 0) $("netErr").textContent = "";
  }

  function openStream(token, marker, force) {
    if (launching && !force) return;
    launching = true;
    window.location.href =
      "stream.html?hostId=" + HOST_ID +
      "&appId=" + APP_ID +
      "&token=" + encodeURIComponent(token) +
      "&pub=" + encodeURIComponent(pub) +
      "&sid=" + encodeURIComponent(marker || "");
  }

  // Короткая пауза, чтобы гость успел увидеть уведомление «Ваш ход!» до перехода в стрим.
  function startTurn(token, marker) {
    if (launching) return;
    launching = true;
    var seconds = Number(personal && personal.myTurnSeconds) || selectedTurnSeconds || 600;
    var mins = Math.max(1, Math.round(seconds / 60));
    var note = window.__mwsNotify;
    if (note) {
      note.toast("Ваш ход!", "Ход " + mins + " мин. Открываем стрим…", 2200);
      if (!note.turnAlreadyNotified(marker)) {
        note.system("Ваш ход!", "Ход " + mins + " мин. Открываем стрим…", "mws-turn-" + marker);
      }
    }
    render();
    setTimeout(function () { openStream(token, marker, true); }, 1500);
  }

  function openAppPicker(token, marker) {
    if (launching) return;
    launching = true;
    window.location.href =
      "apps.html?token=" + encodeURIComponent(token) +
      "&pub=" + encodeURIComponent(pub) +
      "&sid=" + encodeURIComponent(marker || "");
  }

  function closeAdmin() {
    $("adminModal").classList.add("hidden");
    $("err").textContent = "";
    $("pwInput").value = "";
  }

  function openAdmin() {
    $("adminModal").classList.remove("hidden");
    $("err").textContent = "";
    setTimeout(function () { $("pwInput").focus(); }, 30);
  }

  function applyPersonal(st) {
    if (!st || typeof st.myRole === "undefined") return;
    personal = st;
    if (st.myPublicId && st.myPublicId !== pub) {
      pub = st.myPublicId;
      try { localStorage.setItem(PUB_KEY, pub); } catch (e) {}
    }
    if (st.myRole === "active" || st.myRole === "queued") {
      var chosen = Number(st.myTurnSeconds);
      if (TURN_OPTIONS.indexOf(chosen) >= 0) saveTurnSeconds(chosen);
    }
    if (st.myRole === "active" && st.myToken) {
      startTurn(st.myToken, st.myMarker);
      return;
    }
    if (st.myRole === "admin" && st.myToken) {
      openAppPicker(st.myToken, st.myMarker);
      return;
    }
    render();
  }

  function syncPersonal() {
    if (syncing) return;
    syncing = true;
    lastSyncAt = Date.now();
    api("state?id=" + encodeURIComponent(id), "GET")
      .then(function (res) {
        if (res.status === 200) {
          clearConnectionError();
          applyPersonal(res.data);
        }
      })
      .catch(function () {
        showConnectionError();
      })
      .then(function () {
        syncing = false;
        render();
      });
  }

  // Персональный токен/роль не кладём в публичный retained-снимок: запрашиваем
  // /api/queue/state только когда снимок говорит, что наша роль изменилась.
  function roleFromSnapshot() {
    if (!snapshot) return "none";
    if (snapshot.active && snapshot.active.id === pub) return "active";
    if (snapshot.adminActive && snapshot.adminId === pub) return "admin";
    if (snapshot.queue.indexOf(pub) >= 0) return "queued";
    return "none";
  }

  function maybeSyncFromSnapshot() {
    if (syncing || !snapshotFresh()) return;
    if (Date.now() - lastSyncAt < 1500) return;
    var current = personal && personal.myRole ? personal.myRole : "none";
    if (current !== roleFromSnapshot()) syncPersonal();
  }

  function onSnapshot(text) {
    var m;
    try {
      m = JSON.parse(text);
    } catch (e) {
      return;
    }
    if (!m || m.v !== 1 || typeof m.now !== "number" || typeof m.expiresAt !== "number" || !Array.isArray(m.queue)) {
      return;
    }
    m.receivedAt = Date.now();
    snapshot = m;
    if (snapshotFresh()) clearConnectionError();
    render();
    maybeSyncFromSnapshot();
  }

  function render() {
    if (personal && (personal.myRole === "active" || personal.myRole === "admin") && personal.myToken) {
      if (personal.myRole === "active") startTurn(personal.myToken, personal.myMarker);
      else openAppPicker(personal.myToken, personal.myMarker);
      return;
    }

    var fresh = snapshotFresh();
    if (fresh) {
      var active = snapshot.active;
      $("stActive").textContent = snapshot.adminActive
        ? "Администратор (по паролю)"
        : active
        ? active.name || short(active.id)
        : "никто — свободно";
      $("stTimers").textContent = snapshot.adminActive
        ? "без таймера"
        : active
        ? fmt(Math.ceil((active.turnEndsAt - serverNow()) / 1000)) +
          " / AFK " +
          fmt(Math.ceil((active.afkEndsAt - serverNow()) / 1000))
        : "—";
      $("stQueue").textContent = String(snapshot.queue.length);
      var pos = snapshot.queue.indexOf(pub) + 1;
      $("stPos").textContent = pos > 0 ? "№" + pos : "не в очереди";
    } else {
      $("stActive").textContent = "—";
      $("stTimers").textContent = "—";
      $("stQueue").textContent = "—";
      $("stPos").textContent = "—";
    }

    var queued = (fresh && snapshot.queue.indexOf(pub) >= 0) || !!(personal && personal.myRole === "queued");
    if (queued) {
      probeBusy = false;
      joining = false;
      $("joinBtn").disabled = true;
      $("joinBtn").textContent = "Вы в очереди";
    } else if (probeBusy) {
      $("joinBtn").disabled = true;
      $("joinBtn").textContent = "Проверка соединения…";
    } else if (joining) {
      $("joinBtn").disabled = true;
      $("joinBtn").textContent = "Встаём в очередь…";
    } else if (launching) {
      $("joinBtn").disabled = true;
      $("joinBtn").textContent = "Переход…";
    } else {
      $("joinBtn").disabled = false;
      $("joinBtn").textContent = "Встать в очередь";
    }
    $("nameInput").disabled = queued;
    $("leaveBtn").classList.toggle("hidden", !queued);
    renderDuration(queued || probeBusy || joining || launching);
  }

  function tick() {
    if (snapshotFresh()) {
      offlineShown = false;
      clearConnectionError();
    } else if (Date.now() - startedAt > 5000) {
      offlineShown = true;
      showConnectionError();
    }
    render();
    maybeSyncFromSnapshot();
  }

  function sendJoin(name) {
    joining = true;
    render();
    return api("join", "POST", { id: id, name: name, pub: pub, turnSeconds: selectedTurnSeconds })
      .then(function (res) {
        if (res.status === 200) {
          clearConnectionError();
          applyPersonal(res.data);
        } else {
          $("netErr").textContent = res.data && res.data.error ? res.data.error : "Не удалось встать в очередь";
        }
      })
      .catch(function () {
        showConnectionError();
      })
      .then(function () {
        joining = false;
        render();
      });
  }

  function probeErrorText(code) {
    if (code === "bridge-timeout" || code === "no-bridge") {
      return "Проверка соединения не удалась: ПК не отвечает. Попробуйте ещё раз чуть позже.";
    }
    if (code === "busy") {
      return "Проверка соединения сейчас занята. Попробуйте ещё раз через несколько секунд.";
    }
    if (code === "unavailable") {
      return "Проверка соединения сейчас недоступна на ПК. Попробуйте позже.";
    }
    if (code === "no-webrtc") {
      return "Ваш браузер не поддерживает WebRTC — стрим в нём работать не будет.";
    }
    return "Не удалось установить прямое соединение с ПК (WebRTC): ваша сеть или NAT блокирует P2P. Попробуйте другую сеть (Wi-Fi / мобильный интернет) и нажмите «Встать в очередь» ещё раз.";
  }

  function joinQueue() {
    if (probeBusy || joining || launching) return;
    var name = getPlayerName();
    if (!name) {
      $("netErr").textContent = "Введите имя, чтобы встать в очередь";
      $("nameInput").focus();
      return;
    }
    try { localStorage.setItem(NAME_KEY, name); } catch (e) {}
    // Запрос разрешения на системные уведомления — внутри клика, пока браузер считает это жестом.
    if (window.__mwsNotify) window.__mwsNotify.requestPermission();
    if (typeof window.__mwsProbe !== "function") {
      $("netErr").textContent = "";
      sendJoin(name);
      return;
    }
    $("netErr").textContent = "";
    probeBusy = true;
    render();
    // Таймаут проверки (25 с) и m.timeoutMs из config задаёт netcheck.js.
    window.__mwsProbe().then(function (result) {
      probeBusy = false;
      if (result && result.ok) {
        sendJoin(name);
        return;
      }
      render();
      $("netErr").textContent = probeErrorText(result && result.error);
    }).catch(function () {
      probeBusy = false;
      render();
      $("netErr").textContent = probeErrorText("error");
    });
  }

  $("joinBtn").addEventListener("click", joinQueue);
  Array.prototype.forEach.call(durationBtns, function (btn) {
    btn.addEventListener("click", function () {
      if (btn.disabled) return;
      saveTurnSeconds(btn.getAttribute("data-seconds"));
      renderDuration(false);
    });
  });
  $("nameInput").addEventListener("input", function () {
    if ($("netErr").textContent.indexOf("Введите имя") === 0) $("netErr").textContent = "";
  });
  $("nameInput").addEventListener("keydown", function (e) {
    if (e.key === "Enter" && !$("joinBtn").disabled) joinQueue();
  });

  $("leaveBtn").addEventListener("click", function () {
    $("netErr").textContent = "";
    api("leave", "POST", { id: id }).then(function (res) {
      if (res.status === 200) {
        probeBusy = false;
        joining = false;
        applyPersonal(res.data);
      }
    }).catch(function () {
      showConnectionError();
    });
  });

  $("adminBtn").addEventListener("click", openAdmin);
  $("pwCancel").addEventListener("click", closeAdmin);
  $("adminModal").addEventListener("click", function (e) {
    if (e.target === $("adminModal")) closeAdmin();
  });
  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape" && !$("adminModal").classList.contains("hidden")) closeAdmin();
  });

  $("pwBtn").addEventListener("click", function () {
    var pw = $("pwInput").value;
    $("err").textContent = "";
    if (!pw) {
      $("err").textContent = "Введите пароль";
      return;
    }
    api("password", "POST", { id: id, password: pw, pub: pub }).then(function (res) {
      if (res.status === 200) {
        $("pwInput").value = "";
        clearConnectionError();
        applyPersonal(res.data);
      } else {
        $("err").textContent = res.data && res.data.error ? res.data.error : "Неверный пароль";
      }
    }).catch(function () {
      $("err").textContent = OFFLINE_PREFIX;
    });
  });

  $("pwInput").addEventListener("keydown", function (e) {
    if (e.key === "Enter") $("pwBtn").click();
  });

  if (window.__mwsMqtt) window.__mwsMqtt.subscribe(TOPIC_QUEUE, onSnapshot);
  renderDuration(false);
  syncPersonal();
  setInterval(tick, 500);
})();
