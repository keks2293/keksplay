/*
 * Сторож активной сессии на странице стрима:
 * - шлёт активность (для AFK-таймера гостя);
 * - при уходе со страницы просит мост освободить ход;
 * - следит за retained-снимком очереди и возвращает в лобби, если ход забрал администратор;
 * - показывает уведомления «Ваш ход!» и «Осталась 1 минута»;
 * - рисует поверх стрима таймер оставшегося времени хода (в т.ч. в полноэкранном режиме).
 */
(function () {
  "use strict";

  var TOPIC_BASE = window.__MWS_MQTT_TOPIC_BASE__ || "keksplay/mws/afh0t0246be8kgn90nynfyw8mm";
  var TOPIC_QUEUE = TOPIC_BASE + "/queue";

  var q = new URLSearchParams(window.location.search);
  var token = q.get("token") || "";
  var pub = q.get("pub") || "";
  var sid = q.get("sid") || "";
  var id = localStorage.getItem("mwsClientId") || "";
  try {
    if (!pub) pub = localStorage.getItem("mwsPublicId") || "";
  } catch (e) {}

  var lastPing = 0;
  var snapshot = null;
  var graceUntil = Date.now() + 5000;
  var currentTurnMarker = "";
  var oneMinuteMarker = "";
  var countdownEl = null;
  var countdownTimeEl = null;

  function ping() {
    var n = Date.now();
    if (!token || !id || n - lastPing < 4000) return;
    lastPing = n;
    fetch("/api/queue/activity", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: id, token: token }),
    }).catch(function () {});
  }

  ["keydown", "mousemove", "mousedown", "wheel", "touchstart", "pointermove"].forEach(function (ev) {
    window.addEventListener(ev, ping, { passive: true });
  });

  window.addEventListener("pagehide", function () {
    if (!token || !id || window.__queueRedirect) return;
    fetch("/api/queue/leave", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: id, token: token }),
      keepalive: true,
    }).catch(function () {});
  });

  function snapshotFresh() {
    return !!(snapshot && snapshot.now + (Date.now() - snapshot.receivedAt) <= snapshot.expiresAt);
  }

  function validSession() {
    if (!pub || !sid) return false;
    if (snapshot.adminActive && snapshot.adminId === pub && snapshot.adminMarker === sid) return true;
    return isGuestTurn(snapshot.active);
  }

  function serverNow() {
    return snapshot ? snapshot.now + (Date.now() - snapshot.receivedAt) : Date.now();
  }

  function isGuestTurn(active) {
    return !!(active && pub && sid && active.id === pub && active.marker === sid);
  }

  function notifyTurnStart(active) {
    var seconds = Number(active.turnSeconds) || Number(snapshot.turnSeconds) || 600;
    var mins = Math.max(1, Math.round(seconds / 60));
    var note = window.__mwsNotify;
    if (!note) return;
    note.toast("Ваш ход!", "Ход " + mins + " мин", 4000);
    if (!note.turnAlreadyNotified(active.marker)) {
      note.system("Ваш ход!", "Ход " + mins + " мин", "mws-turn-" + active.marker);
    }
  }

  function notifyOneMinute(active) {
    var note = window.__mwsNotify;
    if (!note) return;
    note.toast("Осталась 1 минута", "Ход скоро закончится", 6000);
    note.system("Осталась 1 минута", "Ход заканчивается через минуту", "mws-minute-" + active.marker);
  }

  // Сброс/старт уведомлений при смене активного хода (маркер меняется при каждой выдаче хода).
  function syncTurnNotifications() {
    if (!snapshot) return;
    var active = snapshot.active;
    if (isGuestTurn(active)) {
      if (active.marker !== currentTurnMarker) {
        currentTurnMarker = active.marker || "";
        oneMinuteMarker = "";
        notifyTurnStart(active);
      }
    } else {
      currentTurnMarker = "";
      oneMinuteMarker = "";
    }
  }

  function checkOneMinute() {
    if (!snapshot) return;
    var active = snapshot.active;
    if (!isGuestTurn(active) || oneMinuteMarker === active.marker) return;
    if ((Number(active.turnSeconds) || 0) <= 60) return;
    var remaining = Math.ceil((active.turnEndsAt - serverNow()) / 1000);
    if (remaining <= 0 || remaining > 60) return;
    oneMinuteMarker = active.marker;
    notifyOneMinute(active);
  }

  function formatClock(sec) {
    sec = Math.max(0, Math.floor(sec || 0));
    var m = Math.floor(sec / 60);
    var s = sec % 60;
    return String(m).padStart(2, "0") + ":" + String(s).padStart(2, "0");
  }

  function ensureCountdown() {
    if (countdownEl) return;
    countdownEl = document.createElement("div");
    countdownEl.id = "mws-countdown";
    countdownEl.setAttribute("role", "timer");
    countdownEl.setAttribute("aria-label", "Осталось времени хода");
    countdownEl.style.cssText = [
      "position:fixed",
      "top:12px",
      "right:12px",
      "z-index:2147483647",
      "display:none",
      "align-items:center",
      "padding:8px 14px",
      "border-radius:12px",
      "border:1px solid rgba(148,163,184,.35)",
      "background:rgba(10,15,25,.80)",
      "color:#f8fafc",
      "font:700 20px/1 system-ui,'Segoe UI',Roboto,Arial,sans-serif",
      "font-variant-numeric:tabular-nums",
      "letter-spacing:.02em",
      "box-shadow:0 8px 24px rgba(0,0,0,.45)",
      "pointer-events:none",
      "user-select:none",
      "backdrop-filter:blur(6px)",
      "-webkit-backdrop-filter:blur(6px)",
      "transition:background .2s ease,border-color .2s ease,color .2s ease",
    ].join(";");
    var label = document.createElement("span");
    label.textContent = "ХОД";
    label.style.cssText = "font-size:11px;font-weight:700;letter-spacing:.09em;opacity:.72;margin-right:9px;";
    countdownTimeEl = document.createElement("span");
    countdownTimeEl.id = "mws-countdown-time";
    countdownEl.appendChild(label);
    countdownEl.appendChild(countdownTimeEl);
    (document.body || document.documentElement).appendChild(countdownEl);
  }

  function updateCountdown() {
    ensureCountdown();
    var active = snapshot && snapshot.active;
    if (!isGuestTurn(active)) {
      countdownEl.style.display = "none";
      return;
    }
    var remaining = Math.ceil((active.turnEndsAt - serverNow()) / 1000);
    if (!isFinite(remaining) || remaining < 0) remaining = 0;
    countdownTimeEl.textContent = formatClock(remaining);
    countdownEl.style.display = "flex";
    if (remaining <= 60) {
      countdownEl.style.background = "rgba(185, 28, 28, .88)";
      countdownEl.style.borderColor = "rgba(248, 113, 113, .85)";
      countdownEl.style.color = "#fff";
    } else {
      countdownEl.style.background = "rgba(10, 15, 25, .80)";
      countdownEl.style.borderColor = "rgba(148, 163, 184, .35)";
      countdownEl.style.color = "#f8fafc";
    }
    checkOneMinute();
  }

  function redirectToLobby() {
    window.__queueRedirect = true;
    window.location.href = "/";
  }

  function checkSession() {
    if (!snapshot || !snapshotFresh()) return;
    if (!pub || !sid) return;
    if (validSession()) return;
    if (Date.now() < graceUntil) return;
    redirectToLobby();
  }

  function onSnapshot(text) {
    var m;
    try {
      m = JSON.parse(text);
    } catch (e) {
      return;
    }
    if (!m || m.v !== 1 || typeof m.now !== "number" || typeof m.expiresAt !== "number") return;
    m.receivedAt = Date.now();
    snapshot = m;
    syncTurnNotifications();
    checkSession();
    updateCountdown();
  }

  // Старые ссылки без pub/sid: один раз получаем маркер сессии по токену.
  function recoverSession() {
    if (!token || !id) return;
    fetch("/api/queue/state?id=" + encodeURIComponent(id))
      .then(function (r) { return r.json(); })
      .then(function (st) {
        if (!st || st.myToken !== token || (st.myRole !== "active" && st.myRole !== "admin") || !st.myMarker) {
          redirectToLobby();
          return;
        }
        sid = st.myMarker;
        if (st.myPublicId) pub = st.myPublicId;
        syncTurnNotifications();
        checkSession();
        updateCountdown();
      })
      .catch(function () {});
  }

  if (!token || !id) return;
  if (window.__mwsMqtt) window.__mwsMqtt.subscribe(TOPIC_QUEUE, onSnapshot);
  if (!pub || !sid) recoverSession();
  // Счётчик обновляется локально между снимками, чтобы секунды шли плавно.
  setInterval(updateCountdown, 250);
})();
