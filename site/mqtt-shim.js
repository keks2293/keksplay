/*
 * MQTT-транспорт для Moonlight Web Stream (без туннеля).
 *
 * Статический сайт (Netlify) общается с ПК через публичный MQTT-брокер (WSS):
 * все same-origin запросы /api/* (включая WebRTC-сигналинг и трикл-ICE)
 * пересылаются на локальный web-server.exe через pc/mqtt-bridge.mjs.
 * Видео/аудио/инпут идут напрямую WebRTC P2P между браузером и ПК,
 * минуя брокер и любые релеи.
 */
(function () {
  "use strict";

  var MQTT_URL = window.__MWS_MQTT_URL__ || "wss://broker.hivemq.com:8884/mqtt";
  var TOPIC_BASE = window.__MWS_MQTT_TOPIC_BASE__ || "keksplay/mws/afh0t0246be8kgn90nynfyw8mm";
  var TOPIC_REQ = TOPIC_BASE + "/req";
  var TOPIC_RES = TOPIC_BASE + "/res";

  if (window.__MWS_MQTT_SHIM__) return;
  window.__MWS_MQTT_SHIM__ = true;

  var encoder = new TextEncoder();
  var decoder = new TextDecoder();

  function utf8(str) {
    return encoder.encode(str);
  }

  function bytesToBase64(bytes) {
    var s = "";
    var chunk = 0x8000;
    for (var i = 0; i < bytes.length; i += chunk) {
      s += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(s);
  }

  function base64ToBytes(b64) {
    var bin = atob(b64 || "");
    var out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function u16(n) {
    return new Uint8Array([(n >> 8) & 0xff, n & 0xff]);
  }

  function concat(parts) {
    var total = 0;
    for (var i = 0; i < parts.length; i++) total += parts[i].length;
    var out = new Uint8Array(total);
    var off = 0;
    for (var j = 0; j < parts.length; j++) {
      out.set(parts[j], off);
      off += parts[j].length;
    }
    return out;
  }

  function mqttString(str) {
    var b = utf8(str);
    return concat([u16(b.length), b]);
  }

  function encodeLength(len) {
    var out = [];
    do {
      var d = len % 128;
      len = Math.floor(len / 128);
      if (len > 0) d |= 0x80;
      out.push(d);
    } while (len > 0);
    return new Uint8Array(out);
  }

  function packet(type, flags, body) {
    return concat([new Uint8Array([(type << 4) | flags]), encodeLength(body.length), body]);
  }

  function randomId(prefix) {
    var rnd = "";
    if (window.crypto && crypto.getRandomValues) {
      var a = new Uint8Array(6);
      crypto.getRandomValues(a);
      for (var i = 0; i < a.length; i++) rnd += a[i].toString(16).padStart(2, "0");
    } else {
      rnd = Math.random().toString(36).slice(2);
    }
    return prefix + "-" + rnd;
  }

  function MqttBridge() {
    this.ws = null;
    this.connected = false;
    this.readyPromise = null;
    this.readyResolve = null;
    this.buffer = new Uint8Array(0);
    this.packetId = 1;
    this.reconnectDelay = 500;
    this.pingTimer = null;
    this.onPublish = null;
    this.extraTopics = [];
    this.connect();
  }

  MqttBridge.prototype.connect = function () {
    var self = this;
    self.connected = false;
    self.readyPromise = new Promise(function (resolve) {
      self.readyResolve = resolve;
    });

    var ws;
    try {
      ws = new WebSocket(MQTT_URL, "mqtt");
    } catch (e) {
      self.scheduleReconnect();
      return;
    }
    self.ws = ws;
    ws.binaryType = "arraybuffer";

    ws.onopen = function () {
      var clientId = randomId("mws-web");
      var body = concat([
        mqttString("MQTT"),
        new Uint8Array([4, 2, 0, 60]),
        mqttString(clientId),
      ]);
      ws.send(packet(1, 0, body));
    };

    ws.onmessage = function (ev) {
      self.buffer = concat([self.buffer, new Uint8Array(ev.data)]);
      self.parse();
    };

    ws.onerror = function () {};

    ws.onclose = function () {
      if (self.ws !== ws) return;
      self.connected = false;
      self.ws = null;
      if (self.pingTimer) {
        clearInterval(self.pingTimer);
        self.pingTimer = null;
      }
      self.scheduleReconnect();
    };
  };

  MqttBridge.prototype.scheduleReconnect = function () {
    var self = this;
    var delay = self.reconnectDelay;
    self.reconnectDelay = Math.min(self.reconnectDelay * 2, 5000);
    setTimeout(function () {
      if (!self.ws) self.connect();
    }, delay);
  };

  MqttBridge.prototype.parse = function () {
    var buf = this.buffer;
    while (buf.length > 1) {
      var mult = 1;
      var len = 0;
      var pos = 1;
      var byte;
      do {
        if (pos >= buf.length) return;
        byte = buf[pos++];
        len += (byte & 127) * mult;
        mult *= 128;
      } while (byte & 128);
      if (buf.length < pos + len) return;

      var header = buf[0];
      var body = buf.subarray(pos, pos + len);
      buf = buf.subarray(pos + len);
      var type = header >> 4;

      if (type === 2) {
        this.connected = true;
        this.reconnectDelay = 500;
        this.subscribe(TOPIC_RES);
        for (var extra = 0; extra < this.extraTopics.length; extra++) this.subscribe(this.extraTopics[extra]);
        if (this.readyResolve) this.readyResolve();
        if (this.pingTimer) clearInterval(this.pingTimer);
        var self = this;
        this.pingTimer = setInterval(function () {
          if (self.ws && self.connected) {
            try {
              self.ws.send(new Uint8Array([0xc0, 0x00]));
            } catch (e) {}
          }
        }, 25000);
      } else if (type === 3) {
        if (body.length < 2) continue;
        var topicLen = (body[0] << 8) | body[1];
        var topic = decoder.decode(body.subarray(2, 2 + topicLen));
        var payload = body.subarray(2 + topicLen);
        var qos = (header >> 1) & 3;
        if (qos > 0) payload = payload.subarray(2);
        if (this.onPublish) this.onPublish(topic, payload);
      }
    }
    this.buffer = buf;
  };

  MqttBridge.prototype.subscribe = function (topic) {
    if (!this.ws || !this.connected) return;
    var id = this.packetId++;
    if (this.packetId > 65535) this.packetId = 1;
    var body = concat([u16(id), mqttString(topic), new Uint8Array([0])]);
    this.ws.send(packet(8, 2, body));
  };

  MqttBridge.prototype.publish = function (topic, text) {
    var self = this;
    return self.readyPromise.then(function () {
      var pkt = packet(3, 0, concat([mqttString(topic), utf8(text)]));
      try {
        self.ws.send(pkt);
      } catch (e) {
        return self.readyPromise.then(function () {
          self.ws.send(pkt);
        });
      }
    });
  };

  var mqtt = new MqttBridge();
  var pending = new Map();
  var extraHandlers = new Map();

  function makeHeaders(hs) {
    var headers = new Headers();
    Object.keys(hs || {}).forEach(function (k) {
      try {
        headers.set(k, hs[k]);
      } catch (e) {}
    });
    return headers;
  }

  mqtt.onPublish = function (topic, payload) {
    if (topic !== TOPIC_RES) {
      var extraList = extraHandlers.get(topic);
      if (extraList && extraList.length) {
        var extraText = decoder.decode(payload);
        for (var extraIdx = 0; extraIdx < extraList.length; extraIdx++) {
          try {
            extraList[extraIdx](extraText);
          } catch (e) {}
        }
      }
      return;
    }
    var msg;
    try {
      msg = JSON.parse(decoder.decode(payload));
    } catch (e) {
      return;
    }
    var p = pending.get(msg.id);
    if (!p) return;

    if (msg.error) {
      pending.delete(msg.id);
      clearTimeout(p.retryTimer);
      if (p.signal && p.onAbort) p.signal.removeEventListener("abort", p.onAbort);
      p.reject(new TypeError("MQTT bridge error: " + msg.error));
      return;
    }

    if (msg.chunkText !== undefined) {
      if (p.controller) {
        try {
          p.controller.enqueue(utf8(msg.chunkText));
        } catch (e) {}
      } else {
        p.earlyChunks.push(msg.chunkText);
      }
      return;
    }

    if (msg.done) {
      if (p.controller) {
        try {
          p.controller.close();
        } catch (e) {}
        p.controller = null;
      } else {
        p.ended = true;
      }
      return;
    }

    // Первый ответ: либо поток, либо полный буфер.
    clearTimeout(p.retryTimer);
    p.tries = 0;
    var status = msg.status || 200;
    var init = { status: status, statusText: msg.statusText || "", headers: makeHeaders(msg.headers) };

    if (msg.stream) {
      var controller = null;
      var stream = new ReadableStream({
        start: function (c) {
          controller = c;
          p.controller = c;
          // Буферизуем чанки, которые пришли раньше head (unlikely, но возможно).
          var early = p.earlyChunks || [];
          for (var i = 0; i < early.length; i++) c.enqueue(utf8(early[i]));
          p.earlyChunks = null;
          if (p.ended) c.close();
        },
        cancel: function () {
          p.controller = null;
          pending.delete(msg.id);
          if (p.signal && p.onAbort) p.signal.removeEventListener("abort", p.onAbort);
        },
      });
      p.resolve(new Response(stream, init));
      return;
    }

    pending.delete(msg.id);
    if (p.signal && p.onAbort) p.signal.removeEventListener("abort", p.onAbort);
    var bytes = base64ToBytes(msg.body || "");
    var noBody = status === 204 || status === 205 || status === 304;
    p.resolve(new Response(noBody ? null : bytes, init));
  };

  var nativeFetch = window.fetch.bind(window);

  window.fetch = function (input, init) {
    init = init || {};
    var rawUrl = typeof input === "string" ? input : input && input.url ? input.url : String(input);
    var url;
    try {
      url = new URL(rawUrl, window.location.href);
    } catch (e) {
      return nativeFetch(input, init);
    }
    if (url.origin !== window.location.origin) return nativeFetch(input, init);
    if (!(url.pathname === "/api" || url.pathname.indexOf("/api/") === 0)) {
      return nativeFetch(input, init);
    }

    var method = (init.method || (input && input.method) || "GET").toUpperCase();
    var signal = init.signal || null;
    var headers = {};
    var hs = init.headers || (input && input.headers) || null;
    if (hs) {
      if (typeof hs.forEach === "function") {
        hs.forEach(function (v, k) {
          headers[k] = v;
        });
      } else if (Array.isArray(hs)) {
        hs.forEach(function (pair) {
          headers[pair[0]] = pair[1];
        });
      } else {
        Object.keys(hs).forEach(function (k) {
          headers[k] = hs[k];
        });
      }
    }
    var queueToken = new URLSearchParams(window.location.search).get("token");
    if (queueToken) headers["X-Queue-Token"] = queueToken;

    var bodyPromise;
    var body = init.body;
    if (input && typeof input !== "string" && input.body && body == null) {
      bodyPromise = input.clone().arrayBuffer();
    } else if (body == null) {
      bodyPromise = Promise.resolve(null);
    } else if (typeof body === "string") {
      bodyPromise = Promise.resolve(utf8(body));
    } else if (body instanceof Uint8Array) {
      bodyPromise = Promise.resolve(body);
    } else if (body instanceof ArrayBuffer) {
      bodyPromise = Promise.resolve(new Uint8Array(body));
    } else if (typeof Blob !== "undefined" && body instanceof Blob) {
      bodyPromise = body.arrayBuffer().then(function (b) {
        return new Uint8Array(b);
      });
    } else if (typeof URLSearchParams !== "undefined" && body instanceof URLSearchParams) {
      bodyPromise = Promise.resolve(utf8(body.toString()));
    } else {
      bodyPromise = Promise.resolve(utf8(String(body)));
    }

    return bodyPromise.then(function (bodyBytes) {
      if (signal && signal.aborted) {
        return Promise.reject(new DOMException("The operation was aborted.", "AbortError"));
      }
      return new Promise(function (resolve, reject) {
        var id = randomId("req");
        var msg = {
          id: id,
          method: method,
          path: url.pathname + url.search,
          headers: headers,
          body: bodyBytes ? bytesToBase64(bodyBytes) : "",
        };
        var entry = {
          resolve: resolve,
          reject: reject,
          signal: signal,
          onAbort: null,
          tries: 0,
          retryTimer: null,
          controller: null,
          earlyChunks: [],
          ended: false,
          send: function () {
            mqtt.publish(TOPIC_REQ, JSON.stringify(msg)).catch(function (err) {
              if (pending.delete(id)) {
                if (signal && entry.onAbort) signal.removeEventListener("abort", entry.onAbort);
                clearTimeout(entry.retryTimer);
                reject(err);
              }
            });
          },
        };
        entry.onAbort = function () {
          if (pending.delete(id)) {
            clearTimeout(entry.retryTimer);
            reject(new DOMException("The operation was aborted.", "AbortError"));
          }
        };
        // Повтор при потере QoS 0 (MQTT-брокер публичный).
        entry.retryTimer = setInterval(function () {
          if (!pending.has(id)) {
            clearInterval(entry.retryTimer);
            return;
          }
          entry.tries++;
          if (entry.tries > 2) {
            clearInterval(entry.retryTimer);
            return;
          }
          entry.send();
        }, 6000);
        if (signal) signal.addEventListener("abort", entry.onAbort, { once: true });
        pending.set(id, entry);
        entry.send();
      });
    });
  };

  // Pub/sub для служебных сообщений (например, проверки WebRTC перед очередью).
  window.__mwsMqtt = {
    publish: function (topic, text) {
      return mqtt.publish(topic, text);
    },
    subscribe: function (topic, cb) {
      var list = extraHandlers.get(topic);
      if (!list) {
        list = [];
        extraHandlers.set(topic, list);
        if (mqtt.extraTopics.indexOf(topic) < 0) mqtt.extraTopics.push(topic);
      }
      if (list.indexOf(cb) < 0) list.push(cb);
      mqtt.subscribe(topic);
    },
    unsubscribe: function (topic, cb) {
      var list = extraHandlers.get(topic);
      if (!list) return;
      var i = list.indexOf(cb);
      if (i >= 0) list.splice(i, 1);
    },
  };
})();
