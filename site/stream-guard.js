/*
 * Сторож активной сессии на странице стрима:
 * - шлёт активность (для AFK-таймера гостя);
 * - при уходе со страницы просит мост освободить ход;
 * - следит за retained-снимком очереди и возвращает в лобби, если ход забрал администратор;
 * - показывает уведомления «Ваш ход!» и «Осталась 1 минута».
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
    checkOneMinute();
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
        checkOneMinute();
      })
      .catch(function () {});
  }

  if (!token || !id) return;
  if (window.__mwsMqtt) window.__mwsMqtt.subscribe(TOPIC_QUEUE, onSnapshot);
  if (!pub || !sid) recoverSession();
  setInterval(checkOneMinute, 500);
})();
