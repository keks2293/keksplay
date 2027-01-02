/* Уведомления о ходе: системные (Notification API) и всплывающая плашка в документе. */
(function () {
  "use strict";

  var toastEl = null;
  var toastTitleEl = null;
  var toastSubEl = null;
  var toastTimer = null;

  function notificationsSupported() {
    return typeof window.Notification === "function";
  }

  // Вызывать из обработчика клика/нажатия (жест пользователя), иначе браузер не спросит разрешение.
  function requestPermission() {
    if (!notificationsSupported()) return;
    try {
      if (Notification.permission === "default") {
        var p = Notification.requestPermission();
        if (p && typeof p.catch === "function") p.catch(function () {});
      }
    } catch (e) {}
  }

  function system(title, body, tag) {
    if (!notificationsSupported() || Notification.permission !== "granted") return false;
    try {
      var n = new Notification(title, {
        body: body || "",
        tag: tag || "",
        icon: "/icon.svg",
      });
      n.onclick = function () {
        try {
          window.focus();
          n.close();
        } catch (e) {}
      };
      return true;
    } catch (e) {
      return false;
    }
  }

  // Возвращает true, если о начале этого хода уже уведомляли в этой вкладке
  // (лобби и stream.html используют один и тот же sessionStorage).
  function turnAlreadyNotified(marker) {
    if (!marker) return false;
    var key = "mwsTurnNotified:" + marker;
    try {
      if (sessionStorage.getItem(key)) return true;
      sessionStorage.setItem(key, "1");
      return false;
    } catch (e) {
      return false;
    }
  }

  function ensureToast() {
    if (toastEl) return;
    toastEl = document.createElement("div");
    toastEl.id = "mws-toast";
    toastEl.setAttribute("role", "status");
    toastEl.setAttribute("aria-live", "assertive");
    toastEl.style.cssText = [
      "position:fixed",
      "top:64px",
      "left:50%",
      "transform:translate(-50%,-12px)",
      "z-index:2147483647",
      "max-width:92vw",
      "padding:14px 22px",
      "border-radius:14px",
      "border:1px solid rgba(96,165,250,.65)",
      "background:rgba(13,20,32,.94)",
      "color:#e6edf3",
      "font:600 18px/1.3 system-ui,'Segoe UI',Roboto,Arial,sans-serif",
      "text-align:center",
      "box-shadow:0 14px 40px rgba(0,0,0,.55)",
      "opacity:0",
      "pointer-events:none",
      "user-select:none",
      "transition:opacity .25s ease,transform .25s ease",
    ].join(";");
    toastTitleEl = document.createElement("div");
    toastTitleEl.id = "mws-toast-title";
    toastSubEl = document.createElement("div");
    toastSubEl.id = "mws-toast-sub";
    toastSubEl.style.cssText = "margin-top:4px;font-weight:500;font-size:13px;color:#9fb0c7";
    toastEl.appendChild(toastTitleEl);
    toastEl.appendChild(toastSubEl);
    (document.body || document.documentElement).appendChild(toastEl);
  }

  function toast(title, sub, durationMs) {
    ensureToast();
    toastTitleEl.textContent = title || "";
    toastSubEl.textContent = sub || "";
    toastSubEl.style.display = sub ? "" : "none";
    toastEl.style.opacity = "1";
    toastEl.style.transform = "translate(-50%,0)";
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      toastEl.style.opacity = "0";
      toastEl.style.transform = "translate(-50%,-12px)";
    }, Math.max(1000, Number(durationMs) || 4500));
  }

  window.__mwsNotify = {
    requestPermission: requestPermission,
    system: system,
    turnAlreadyNotified: turnAlreadyNotified,
    toast: toast,
  };
})();
