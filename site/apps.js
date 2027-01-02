/* Выбор приложения для VIP-входа по паролю. */
(function () {
  "use strict";

  var HOST_ID = 1317501;
  var KEY = "mwsClientId";
  var PUB_KEY = "mwsPublicId";
  var HIDDEN_APPS = ["virtual display", "desktop"];
  var TOPIC_BASE = window.__MWS_MQTT_TOPIC_BASE__ || "keksplay/mws/afh0t0246be8kgn90nynfyw8mm";
  var TOPIC_QUEUE = TOPIC_BASE + "/queue";

  var params = new URLSearchParams(window.location.search);
  var token = params.get("token") || "";
  if (!token) {
    window.location.replace("/");
    return;
  }
  var marker = params.get("sid") || "";
  var pub = params.get("pub") || "";
  try {
    if (!pub) pub = localStorage.getItem(PUB_KEY) || "";
  } catch (e) {}

  var id = localStorage.getItem(KEY);
  if (!id) {
    var a = new Uint8Array(6);
    if (window.crypto && crypto.getRandomValues) crypto.getRandomValues(a);
    else for (var i = 0; i < a.length; i++) a[i] = Math.floor(Math.random() * 256);
    id = "p-" + Array.from(a, function (b) { return b.toString(16).padStart(2, "0"); }).join("");
    localStorage.setItem(KEY, id);
  }

  var $ = function (el) { return document.getElementById(el); };
  var redirected = false;
  var snapshot = null;
  var graceUntil = Date.now() + 4000;

  function backToLobby() {
    if (redirected) return;
    redirected = true;
    window.location.replace("/");
  }

  function appImg(appId) {
    return "/api/app/image?host_id=" + HOST_ID + "&app_id=" + appId + "&force_refresh=false";
  }

  function makeCard(app) {
    var link = document.createElement("a");
    link.className = "app-card";
    link.href =
      "stream.html?hostId=" + HOST_ID +
      "&appId=" + encodeURIComponent(app.app_id) +
      "&token=" + encodeURIComponent(token) +
      "&pub=" + encodeURIComponent(pub) +
      "&sid=" + encodeURIComponent(marker);

    var thumb = document.createElement("div");
    thumb.className = "app-thumb";
    var letter = document.createElement("span");
    letter.textContent = (app.title || "?").trim().charAt(0).toUpperCase();
    var img = document.createElement("img");
    img.alt = "";
    thumb.appendChild(letter);
    thumb.appendChild(img);
    fetch(appImg(app.app_id))
      .then(function (r) { return r.ok ? r.blob() : null; })
      .then(function (blob) {
        if (blob && blob.size > 0) img.src = URL.createObjectURL(blob);
        else img.remove();
      })
      .catch(function () { img.remove(); });

    var name = document.createElement("div");
    name.className = "app-name";
    name.textContent = app.title || "Приложение";

    link.appendChild(thumb);
    link.appendChild(name);
    return link;
  }

  function loadApps() {
    return fetch("/api/apps?host_id=" + HOST_ID)
      .then(function (r) { return r.json(); })
      .then(function (data) {
        var apps = (data && data.apps ? data.apps : []).filter(function (app) {
          return app && app.title && HIDDEN_APPS.indexOf(String(app.title).trim().toLowerCase()) < 0;
        });
        var list = $("apps");
        list.innerHTML = "";
        apps.forEach(function (app) { list.appendChild(makeCard(app)); });
        $("state").textContent = apps.length ? "" : "На ПК не найдено ни одного приложения.";
        $("state").style.display = apps.length ? "none" : "";
      })
      .catch(function () {
        $("state").textContent = "Нет связи с ПК. Проверьте, запущен ли мост (pc/start-bridge.cmd).";
      });
  }

  function snapshotFresh() {
    return !!(snapshot && snapshot.now + (Date.now() - snapshot.receivedAt) <= snapshot.expiresAt);
  }

  function validVipSession() {
    return !!(pub && marker && snapshot.vipActive && snapshot.vipId === pub && snapshot.vipMarker === marker);
  }

  function checkSession() {
    if (!marker || !pub || !snapshot || !snapshotFresh()) return;
    if (validVipSession()) return;
    if (Date.now() < graceUntil) return;
    backToLobby();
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

  // Обратная совместимость со старыми ссылками без pub/sid: один раз проверяем токен.
  function recoverSession() {
    return fetch("/api/queue/state?id=" + encodeURIComponent(id))
      .then(function (r) { return r.json(); })
      .then(function (st) {
        if (st && st.myRole === "vip" && st.myToken === token && st.myMarker) {
          marker = st.myMarker;
          if (st.myPublicId) pub = st.myPublicId;
          checkSession();
        } else {
          backToLobby();
        }
      })
      .catch(function () {});
  }

  $("exitVip").addEventListener("click", function () {
    var btn = $("exitVip");
    btn.disabled = true;
    fetch("/api/queue/leave", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: id, token: token }),
    })
      .catch(function () {})
      .then(function () { backToLobby(); });
  });

  loadApps();
  if (!marker || !pub) recoverSession();
  if (window.__mwsMqtt) window.__mwsMqtt.subscribe(TOPIC_QUEUE, onSnapshot);
})();
