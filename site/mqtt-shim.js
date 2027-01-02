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

  var MQTT_PING_MS = 25000;
  var MQTT_WATCHDOG_MS = 45000;
  var REQUEST_RETRY_MS = 2500;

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
    var self = this;
    this.ws = null;
    this.connected = false;
    this.ready = false;
    this.readyPromise = null;
    this.readyResolve = null;
    this.readyReject = null;
    this.buffer = new Uint8Array(0);
    this.packetId = 1;
    this.reconnectDelay = 500;
    this.reconnectTimer = null;
    this.pingTimer = null;
    this.lastRecvAt = 0;
    this.onPublish = null;
    this.onTransportClose = null;
    this.extraTopics = [];
    this.connSubs = {}; // темы, подписка на которые отправлена на текущем соединении
    this.pendingSubs = {}; // packetId -> тема (ждём SUBACK)
    this.watchdogTimer = setInterval(function () {
      if (self.ws && Date.now() - self.lastRecvAt > MQTT_WATCHDOG_MS) {
        self.drop(self.ws, "watchdog");
      }
    }, 5000);
    this.connect();
  }

  MqttBridge.prototype.rejectReady = function (err) {
    if (!this.readyReject) return;
    var reject = this.readyReject;
    this.readyResolve = null;
    this.readyReject = null;
    reject(err);
  };

  MqttBridge.prototype.maybeReady = function () {
    if (!this.connected || this.ready || !this.readyResolve) return;
    for (var k in this.pendingSubs) {
      if (Object.prototype.hasOwnProperty.call(this.pendingSubs, k)) return;
    }
    this.ready = true;
    var resolve = this.readyResolve;
    this.readyResolve = null;
    this.readyReject = null;
    resolve();
  };

  MqttBridge.prototype.connect = function () {
    var self = this;
    self.connected = false;
    self.ready = false;
    self.buffer = new Uint8Array(0);
    self.connSubs = {};
    self.pendingSubs = {};
    self.readyPromise = new Promise(function (resolve, reject) {
      self.readyResolve = resolve;
      self.readyReject = reject;
    });
    // Никто может не ждать readyPromise в момент обрыва — не даём unhandledrejection.
    self.readyPromise.catch(function () {});

    var ws;
    try {
      ws = new WebSocket(MQTT_URL, "mqtt");
    } catch (e) {
      self.rejectReady(e);
      self.scheduleReconnect();
      return;
    }
    self.ws = ws;
    ws.binaryType = "arraybuffer";

    ws.onopen = function () {
      if (self.ws !== ws) return;
      self.lastRecvAt = Date.now();
      var clientId = randomId("mws-web");
      var body = concat([
        mqttString("MQTT"),
        new Uint8Array([4, 2, 0, 60]),
        mqttString(clientId),
      ]);
      try {
        ws.send(packet(1, 0, body));
      } catch (e) {
        self.drop(ws, "connect-send-failed");
      }
    };

    ws.onmessage = function (ev) {
      if (self.ws !== ws) return;
      self.lastRecvAt = Date.now();
      self.buffer = concat([self.buffer, new Uint8Array(ev.data)]);
      self.parse();
    };

    ws.onerror = function () {};

    ws.onclose = function () {
      self.drop(ws, "closed");
    };
  };

  MqttBridge.prototype.drop = function (ws, reason) {
    if (!ws || this.ws !== ws) return;
    this.ws = null;
    this.connected = false;
    this.ready = false;
    this.buffer = new Uint8Array(0);
    this.connSubs = {};
    this.pendingSubs = {};
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    this.rejectReady(new Error("MQTT disconnected: " + reason));
    try {
      ws.close();
    } catch (e) {}
    if (this.onTransportClose) {
      try {
        this.onTransportClose(reason);
      } catch (e) {}
    }
    this.scheduleReconnect();
  };

  MqttBridge.prototype.scheduleReconnect = function () {
    var self = this;
    if (self.reconnectTimer) return;
    var delay = self.reconnectDelay;
    self.reconnectDelay = Math.min(self.reconnectDelay * 2, 5000);
    self.reconnectTimer = setTimeout(function () {
      self.reconnectTimer = null;
      if (!self.ws) self.connect();
    }, delay);
  };

  MqttBridge.prototype.sendSubscribe = function (topic) {
    if (!this.ws || !this.connected || this.connSubs[topic]) return;
    var id = this.packetId++;
    if (this.packetId > 65535) this.packetId = 1;
    this.connSubs[topic] = true;
    this.pendingSubs[id] = topic;
    var body = concat([u16(id), mqttString(topic), new Uint8Array([0])]);
    try {
      this.ws.send(packet(8, 2, body));
    } catch (e) {
      this.drop(this.ws, "subscribe-send-failed");
    }
  };

  MqttBridge.prototype.parse = function () {
    var ws = this.ws;
    var buf = this.buffer;
    while (buf.length > 1) {
      var mult = 1;
      var len = 0;
      var pos = 1;
      var byte;
      do {
        if (pos >= buf.length) {
          this.buffer = buf;
          return;
        }
        byte = buf[pos++];
        len += (byte & 127) * mult;
        mult *= 128;
      } while (byte & 128);
      if (buf.length < pos + len) {
        this.buffer = buf;
        return;
      }

      var header = buf[0];
      var body = buf.subarray(pos, pos + len);
      buf = buf.subarray(pos + len);
      var type = header >> 4;

      if (type === 2) {
        // CONNACK: код возврата должен быть 0.
        var rc = body.length >= 2 ? body[1] : -1;
        if (rc !== 0) {
          this.drop(ws, "connack-" + rc);
          return;
        }
        this.connected = true;
        this.reconnectDelay = 500;
        this.sendSubscribe(TOPIC_RES);
        for (var extra = 0; extra < this.extraTopics.length; extra++) {
          this.sendSubscribe(this.extraTopics[extra]);
        }
        if (this.ws !== ws) return;
        var self = this;
        if (this.pingTimer) clearInterval(this.pingTimer);
        this.pingTimer = setInterval(function () {
          if (self.ws === ws && self.connected) {
            try {
              ws.send(new Uint8Array([0xc0, 0x00]));
            } catch (e) {
              self.drop(ws, "ping-send-failed");
            }
          }
        }, MQTT_PING_MS);
        this.maybeReady();
      } else if (type === 9) {
        // SUBACK: ready только после подтверждения всех подписок.
        if (body.length < 3) {
          this.drop(ws, "bad-suback");
          return;
        }
        var pid = (body[0] << 8) | body[1];
        var failed = false;
        for (var i = 2; i < body.length; i++) {
          if (body[i] === 0x80) failed = true;
        }
        if (failed) {
          this.drop(ws, "suback-failed");
          return;
        }
        delete this.pendingSubs[pid];
        this.maybeReady();
      } else if (type === 3) {
        if (body.length < 2) continue;
        var topicLen = (body[0] << 8) | body[1];
        var topic = decoder.decode(body.subarray(2, 2 + topicLen));
        var payload = body.subarray(2 + topicLen);
        var qos = (header >> 1) & 3;
        if (qos > 0) payload = payload.subarray(2);
        if (this.onPublish) this.onPublish(topic, payload);
        if (this.ws !== ws) return;
      }
    }
    if (this.ws === ws) this.buffer = buf;
  };

  MqttBridge.prototype.subscribe = function (topic) {
    if (!topic) return;
    if (this.extraTopics.indexOf(topic) < 0) this.extraTopics.push(topic);
    if (this.connected) this.sendSubscribe(topic);
  };

  MqttBridge.prototype.publish = function (topic, text, opts) {
    var self = this;
    var flags = opts && opts.retain ? 1 : 0;
    return self.readyPromise.then(function () {
      var ws = self.ws;
      if (!ws || !self.connected) throw new Error("MQTT not connected");
      var pkt = packet(3, flags, concat([mqttString(topic), utf8(text)]));
      try {
        ws.send(pkt);
      } catch (e) {
        self.drop(ws, "send-failed");
        throw e;
      }
    });
  };

  var mqtt = new MqttBridge();
  var pending = new Map();
  var extraHandlers = new Map();

  function stopRetry(entry) {
    if (entry.retryTimer) {
      clearInterval(entry.retryTimer);
      entry.retryTimer = null;
    }
  }

  function cleanupEntry(id, entry) {
    if (pending.get(id) === entry) pending.delete(id);
    stopRetry(entry);
    if (entry.signal && entry.onAbort) {
      try {
        entry.signal.removeEventListener("abort", entry.onAbort);
      } catch (e) {}
    }
  }

  function failEntry(id, entry, err) {
    cleanupEntry(id, entry);
    if (entry.failed) return;
    entry.failed = true;
    if (entry.controller) {
      var c = entry.controller;
      entry.controller = null;
      try {
        c.error(err);
      } catch (e) {}
      return;
    }
    if (!entry.settled) {
      entry.settled = true;
      try {
        entry.reject(err);
      } catch (e) {}
    }
  }

  // При обрыве MQTT отклоняем ожидающие fetch и аварийно завершаем активные стримы:
  // иначе вызывающий код (WebRTC-сигналинг) ждал бы ответа до бесконечности.
  mqtt.onTransportClose = function (reason) {
    var err = new TypeError("MQTT connection lost: " + reason);
    var list = [];
    pending.forEach(function (entry, id) {
      list.push([id, entry]);
    });
    for (var i = 0; i < list.length; i++) failEntry(list[i][0], list[i][1], err);
  };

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
      failEntry(msg.id, p, new TypeError("MQTT bridge error: " + msg.error));
      return;
    }

    if (msg.chunkText !== undefined) {
      if (msg.seq !== p.nextSeq) {
        failEntry(
          msg.id,
          p,
          new TypeError("MQTT stream gap: expected chunk " + p.nextSeq + ", got " + msg.seq)
        );
        return;
      }
      p.nextSeq++;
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
      if (msg.seq !== p.nextSeq) {
        failEntry(
          msg.id,
          p,
          new TypeError("MQTT stream ended early: expected " + p.nextSeq + " chunks, got " + msg.seq)
        );
        return;
      }
      if (p.controller) {
        var ctrl = p.controller;
        p.controller = null;
        try {
          ctrl.close();
        } catch (e) {}
        cleanupEntry(msg.id, p);
      } else {
        p.ended = true;
      }
      return;
    }

    // Первый ответ: либо поток, либо полный буфер.
    if (p.settled) return;
    stopRetry(p);
    p.tries = 0;
    var status = msg.status || 200;
    var init = { status: status, statusText: msg.statusText || "", headers: makeHeaders(msg.headers) };

    if (msg.stream) {
      var controller = null;
      var stream = new ReadableStream({
        start: function (c) {
          controller = c;
          p.controller = c;
          p.settled = true;
          // Буферизуем чанки, которые пришли раньше head (unlikely, но возможно).
          var early = p.earlyChunks || [];
          for (var i = 0; i < early.length; i++) c.enqueue(utf8(early[i]));
          p.earlyChunks = null;
          if (p.ended) {
            p.ended = false;
            p.controller = null;
            try {
              c.close();
            } catch (e) {}
            cleanupEntry(msg.id, p);
          }
        },
        cancel: function () {
          p.controller = null;
          cleanupEntry(msg.id, p);
        },
      });
      p.settled = true;
      p.resolve(new Response(stream, init));
      return;
    }

    p.settled = true;
    cleanupEntry(msg.id, p);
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
          nextSeq: 0,
          settled: false,
          failed: false,
          send: function () {
            mqtt.publish(TOPIC_REQ, JSON.stringify(msg)).catch(function (err) {
              if (pending.get(id) === entry) failEntry(id, entry, err);
            });
          },
        };
        entry.onAbort = function () {
          if (pending.get(id) === entry) {
            failEntry(id, entry, new DOMException("The operation was aborted.", "AbortError"));
          }
        };
        // Повтор при потере QoS 0 (MQTT-брокер публичный).
        entry.retryTimer = setInterval(function () {
          if (pending.get(id) !== entry) {
            stopRetry(entry);
            return;
          }
          entry.tries++;
          if (entry.tries > 2) {
            stopRetry(entry);
            return;
          }
          entry.send();
        }, REQUEST_RETRY_MS);
        if (signal) signal.addEventListener("abort", entry.onAbort, { once: true });
        pending.set(id, entry);
        entry.send();
      });
    });
  };

  // Pub/sub для служебных сообщений (проверка WebRTC, push-снимок очереди).
  window.__mwsMqtt = {
    publish: function (topic, text, opts) {
      return mqtt.publish(topic, text, opts);
    },
    subscribe: function (topic, cb) {
      var list = extraHandlers.get(topic);
      if (!list) {
        list = [];
        extraHandlers.set(topic, list);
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
