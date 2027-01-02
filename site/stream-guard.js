/*
 * Сторож активной сессии на странице стрима:
 * - шлёт активность (для AFK-таймера гостя);
 * - при уходе со страницы просит мост освободить ход;
 * - следит за retained-снимком очереди и возвращает в лобби, если ход забрал администратор.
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
    return !!(snapshot.active && snapshot.active.id === pub && snapshot.active.marker === sid);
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
    checkSession();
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
        checkSession();
      })
      .catch(function () {});
  }

  if (!token || !id) return;
  if (window.__mwsMqtt) window.__mwsMqtt.subscribe(TOPIC_QUEUE, onSnapshot);
  if (!pub || !sid) recoverSession();
})();
