/* Очередь Moonlight Web Stream поверх MQTT-моста (без туннеля). */
(function () {
  "use strict";

  var HOST_ID = 1317501;
  var APP_ID = 440826791;
  var KEY = "mwsClientId";
  var NAME_KEY = "mwsPlayerName";

  var id = localStorage.getItem(KEY);
  if (!id) {
    var a = new Uint8Array(6);
    if (window.crypto && crypto.getRandomValues) crypto.getRandomValues(a);
    else for (var i = 0; i < a.length; i++) a[i] = Math.floor(Math.random() * 256);
    id = "p-" + Array.from(a, function (b) { return b.toString(16).padStart(2, "0"); }).join("");
    localStorage.setItem(KEY, id);
  }

  var $ = function (el) { return document.getElementById(el); };
  var launching = false;
  var probeBusy = false;
  var probeFailed = false;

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

  function short(id) {
    return id && id.length > 12 ? id.slice(0, 10) + "…" : (id || "—");
  }

  function openStream(token) {
    if (launching) return;
    launching = true;
    window.location.href =
      "stream.html?hostId=" + HOST_ID + "&appId=" + APP_ID + "&token=" + encodeURIComponent(token);
  }

  function openAppPicker(token) {
    if (launching) return;
    launching = true;
    window.location.href = "apps.html?token=" + encodeURIComponent(token);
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

  function render(st) {
    if (st.myToken && (st.myRole === "active" || st.myRole === "vip")) {
      $("statusBox").innerHTML =
        '<div class="row"><span class="k">Доступ</span><span class="v turn">Разрешён</span></div>' +
        '<div class="row"><span class="k">Режим</span><span class="v">' +
        (st.myRole === "vip" ? "По паролю, без таймера" : "Ваш ход") + "</span></div>";
      $("joinBtn").disabled = true;
      $("leaveBtn").classList.add("hidden");
      if (st.myRole === "vip") openAppPicker(st.myToken);
      else openStream(st.myToken);
      return;
    }

    $("stActive").textContent = st.vipActive
      ? "VIP (по паролю)"
      : st.active
      ? st.active.name || short(st.active.id)
      : "никто — свободно";
    $("stTimers").textContent = st.vipActive
      ? "без таймера"
      : st.active
      ? fmt(st.active.remainingSec) + " / AFK " + fmt(st.active.afkRemainingSec)
      : "—";
    $("stQueue").textContent = String(st.queue.length);
    $("stPos").textContent = st.position > 0 ? "№" + st.position : "не в очереди";

    var queued = st.myRole === "queued";
    if (queued) {
      probeBusy = false;
      probeFailed = false;
      $("joinBtn").disabled = true;
      $("joinBtn").textContent = "Вы в очереди";
    } else if (probeBusy) {
      $("joinBtn").disabled = true;
      $("joinBtn").textContent = "Проверка соединения…";
    } else if (probeFailed) {
      $("joinBtn").disabled = false;
      $("joinBtn").textContent = "Всё равно встать в очередь";
    } else {
      $("joinBtn").disabled = false;
      $("joinBtn").textContent = "Встать в очередь";
    }
    $("nameInput").disabled = queued;
    $("leaveBtn").classList.toggle("hidden", !queued);
  }

  function refresh() {
    return api("state?id=" + encodeURIComponent(id), "GET").then(function (res) {
      if (res.status === 200) {
        if ($("netErr").textContent.indexOf("Нет связи с ПК") === 0) $("netErr").textContent = "";
        render(res.data);
      }
    }).catch(function () {
      $("netErr").textContent = "Нет связи с ПК. Проверьте, запущен ли мост (pc/start-bridge.cmd).";
    });
  }

  function sendJoin(name) {
    return api("join", "POST", { id: id, name: name }).then(function (res) {
      if (res.status === 200) render(res.data);
      else $("netErr").textContent = res.data && res.data.error ? res.data.error : "Не удалось встать в очередь";
    }).catch(function () {
      $("netErr").textContent = "Нет связи с ПК. Проверьте, запущен ли мост (pc/start-bridge.cmd).";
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
      return "Проверка соединения недоступна на ПК. Можно нажать «Всё равно встать в очередь».";
    }
    if (code === "no-webrtc") {
      return "Ваш браузер не поддерживает WebRTC — стрим в нём работать не будет.";
    }
    return "Не удалось установить прямое соединение с ПК (WebRTC): ваша сеть или NAT блокирует P2P. Попробуйте другую сеть (Wi-Fi / мобильный интернет) или нажмите «Всё равно встать в очередь».";
  }

  function joinQueue() {
    if (probeBusy) return;
    var name = getPlayerName();
    if (!name) {
      $("netErr").textContent = "Введите имя, чтобы встать в очередь";
      $("nameInput").focus();
      return;
    }
    try { localStorage.setItem(NAME_KEY, name); } catch (e) {}
    if (probeFailed) {
      // Гость уже видел ошибку проверки и осознанно нажал «Всё равно встать в очередь».
      probeFailed = false;
      $("netErr").textContent = "";
      sendJoin(name);
      return;
    }
    if (typeof window.__mwsProbe !== "function") {
      $("netErr").textContent = "";
      sendJoin(name);
      return;
    }
    $("netErr").textContent = "";
    probeBusy = true;
    $("joinBtn").disabled = true;
    $("joinBtn").textContent = "Проверка соединения…";
    window.__mwsProbe(16000).then(function (result) {
      probeBusy = false;
      if (result && result.ok) {
        $("joinBtn").textContent = "Встать в очередь";
        sendJoin(name);
        return;
      }
      probeFailed = true;
      $("joinBtn").disabled = false;
      $("joinBtn").textContent = "Всё равно встать в очередь";
      $("netErr").textContent = probeErrorText(result && result.error);
    }).catch(function () {
      probeBusy = false;
      probeFailed = true;
      $("joinBtn").disabled = false;
      $("joinBtn").textContent = "Всё равно встать в очередь";
      $("netErr").textContent = probeErrorText("error");
    });
  }

  $("joinBtn").addEventListener("click", joinQueue);
  $("nameInput").addEventListener("input", function () {
    if ($("netErr").textContent.indexOf("Введите имя") === 0) $("netErr").textContent = "";
  });
  $("nameInput").addEventListener("keydown", function (e) {
    if (e.key === "Enter" && !$("joinBtn").disabled) joinQueue();
  });

  $("leaveBtn").addEventListener("click", function () {
    $("netErr").textContent = "";
    api("leave", "POST", { id: id }).then(function () { refresh(); });
  });

  $("adminBtn").addEventListener("click", openAdmin);
  $("vipBtn").addEventListener("click", openAdmin);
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
    api("password", "POST", { id: id, password: pw }).then(function (res) {
      if (res.status === 200) {
        $("pwInput").value = "";
        render(res.data);
      } else {
        $("err").textContent = res.data && res.data.error ? res.data.error : "Неверный пароль";
      }
    }).catch(function () {
      $("err").textContent = "Нет связи с ПК";
    });
  });

  $("pwInput").addEventListener("keydown", function (e) {
    if (e.key === "Enter") $("pwBtn").click();
  });

  refresh();
  setInterval(refresh, 2000);
})();
