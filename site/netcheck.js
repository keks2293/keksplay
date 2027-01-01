/*
 * Проверка прямого WebRTC-соединения «браузер гостя ↔ ПК» до постановки в очередь.
 * Сигналинг идёт через MQTT (window.__mwsMqtt из mqtt-shim.js), на ПК отвечает
 * лёгкий werift-пир в pc/mqtt-bridge.mjs. Проверка не запускает игру и не трогает стрим.
 */
(function () {
  "use strict";

  var TOPIC_BASE = window.__MWS_MQTT_TOPIC_BASE__ || "keksplay/mws/afh0t0246be8kgn90nynfyw8mm";
  var TOPIC_REQ = TOPIC_BASE + "/probe/req";
  var TOPIC_RES = TOPIC_BASE + "/probe/res";

  function randomId() {
    var a = new Uint8Array(8);
    if (window.crypto && crypto.getRandomValues) crypto.getRandomValues(a);
    else for (var i = 0; i < a.length; i++) a[i] = Math.floor(Math.random() * 256);
    var s = "";
    for (var j = 0; j < a.length; j++) s += a[j].toString(16).padStart(2, "0");
    return "probe-" + s;
  }

  function probe(timeoutMs) {
    return new Promise(function (resolve) {
      if (!window.RTCPeerConnection) {
        resolve({ ok: false, error: "no-webrtc" });
        return;
      }
      if (!window.__mwsMqtt) {
        resolve({ ok: false, error: "no-bridge" });
        return;
      }
      var mqtt = window.__mwsMqtt;
      var id = randomId();
      var limit = Math.max(5000, Math.min(30000, Number(timeoutMs) || 16000));
      var pc = null;
      var dc = null;
      var finished = false;
      var haveRemote = false;
      var pendingRemote = [];
      var configTimer = null;
      var timer = null;

      function publish(obj) {
        try {
          var p = mqtt.publish(TOPIC_REQ, JSON.stringify(obj));
          if (p && p.catch) p.catch(function () {});
        } catch (e) {}
      }

      function finish(ok, error) {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        clearTimeout(configTimer);
        try {
          mqtt.unsubscribe(TOPIC_RES, onRes);
        } catch (e) {}
        publish({ id: id, kind: "bye" });
        if (pc) {
          try {
            pc.onicecandidate = null;
            pc.onconnectionstatechange = null;
          } catch (e) {}
          try {
            pc.close();
          } catch (e) {}
        }
        resolve({ ok: !!ok, error: error || null });
      }

      function startTimer(ms) {
        clearTimeout(timer);
        timer = setTimeout(function () {
          finish(false, "timeout");
        }, ms);
      }

      function flushRemote() {
        if (!pc || !haveRemote) return;
        var list = pendingRemote.splice(0);
        for (var i = 0; i < list.length; i++) addRemoteCandidate(list[i]);
      }

      function addRemoteCandidate(candidate) {
        try {
          var p = pc.addIceCandidate(candidate);
          if (p && p.catch) p.catch(function () {});
        } catch (e) {}
      }

      function createPeer(iceServers) {
        try {
          pc = new RTCPeerConnection({ iceServers: iceServers || [] });
        } catch (e) {
          finish(false, "webrtc-create-failed");
          return;
        }
        pc.onicecandidate = function (e) {
          if (finished || !e.candidate) return;
          var cand;
          try {
            cand = e.candidate.toJSON ? e.candidate.toJSON() : e.candidate;
          } catch (err) {
            cand = e.candidate;
          }
          publish({ id: id, kind: "candidate", candidate: cand });
        };
        pc.onconnectionstatechange = function () {
          if (finished || !pc) return;
          if (pc.connectionState === "failed") finish(false, "ice-failed");
        };
        try {
          dc = pc.createDataChannel("probe", { ordered: true });
        } catch (e) {
          finish(false, "datachannel-failed");
          return;
        }
        dc.onopen = function () {
          try {
            dc.send("ping");
          } catch (e) {}
        };
        dc.onmessage = function (ev) {
          if (ev && ev.data === "pong") finish(true, null);
        };
        startTimer(limit);
        pc.createOffer()
          .then(function (offer) {
            return pc.setLocalDescription(offer);
          })
          .then(function () {
            if (finished) return;
            publish({ id: id, kind: "offer", sdp: pc.localDescription.sdp });
          })
          .catch(function () {
            finish(false, "offer-failed");
          });
      }

      function onRes(text) {
        if (finished) return;
        var m;
        try {
          m = JSON.parse(text);
        } catch (e) {
          return;
        }
        if (!m || m.id !== id) return;

        if (m.kind === "config") {
          clearTimeout(configTimer);
          if (!pc) createPeer(m.iceServers);
          return;
        }
        if (m.kind === "answer") {
          if (!pc || typeof m.sdp !== "string") return;
          pc.setRemoteDescription({ type: "answer", sdp: m.sdp })
            .then(function () {
              haveRemote = true;
              flushRemote();
            })
            .catch(function () {
              finish(false, "answer-failed");
            });
          return;
        }
        if (m.kind === "candidate") {
          if (!pc || !m.candidate) return;
          if (!haveRemote) pendingRemote.push(m.candidate);
          else addRemoteCandidate(m.candidate);
          return;
        }
        if (m.kind === "result" && !m.ok) {
          finish(false, m.error || "failed");
        }
      }

      mqtt.subscribe(TOPIC_RES, onRes);
      publish({ id: id, kind: "hello" });
      configTimer = setTimeout(function () {
        finish(false, "bridge-timeout");
      }, 5000);
    });
  }

  window.__mwsProbe = probe;
})();
