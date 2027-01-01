#!/usr/bin/env node
/*
 * MQTT-мост и очередь для Moonlight Web Stream (без туннеля).
 *
 * 1. Проксирует /api/* со статического сайта (Netlify) на локальный
 *    web-server.exe с заголовком X-Forwarded-User (вход без PIN).
 * 2. Управляет очередью игроков: ход 15 минут, AFK 60 секунд;
 *    пароль (QUEUE_PASSWORD) даёт вход вне очереди и без таймера.
 * 3. Видео/аудио/инпут идут напрямую WebRTC P2P, минуя брокер.
 *
 * Запуск: node pc/mqtt-bridge.mjs
 */

import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

// werift нужен только для проверки WebRTC до очереди; без него мост продолжает работать,
// а проверка отвечает браузеру «unavailable» (можно встать в очередь без проверки).
let RTCPeerConnection = null;
try {
  ({ RTCPeerConnection } = await import("werift"));
} catch (e) {
  console.error("[probe] werift is not installed, WebRTC preflight disabled:", e && e.message ? e.message : e);
}

const MQTT_URL = process.env.MQTT_URL || "wss://broker.hivemq.com:8884/mqtt";
const TOPIC_BASE = process.env.MQTT_TOPIC_BASE || "keksplay/mws/afh0t0246be8kgn90nynfyw8mm";
const TOPIC_REQ = TOPIC_BASE + "/req";
const TOPIC_RES = TOPIC_BASE + "/res";
const TOPIC_PROBE_REQ = TOPIC_BASE + "/probe/req";
const TOPIC_PROBE_RES = TOPIC_BASE + "/probe/res";
const TARGET = (process.env.MWS_TARGET || "http://127.0.0.1:8080").replace(/\/+$/, "");
const FORWARDED_HEADER = process.env.MWS_FORWARDED_HEADER || "X-Forwarded-User";
const FORWARDED_USER = process.env.MWS_FORWARDED_USER || "keks";
const HOST_ID = Number(process.env.MWS_HOST_ID || "1317501");

const QUEUE_PASSWORD = process.env.QUEUE_PASSWORD || "keks2026";
const TURN_SECONDS = Number(process.env.TURN_SECONDS || "900");
const AFK_SECONDS = Number(process.env.AFK_SECONDS || "60");
const STATE_FILE = join(dirname(fileURLToPath(import.meta.url)), "queue-state.json");

// Проверка WebRTC-соединения «браузер гостя ↔ ПК» до постановки в очередь.
const PROBE_TIMEOUT_MS = Number(process.env.PROBE_TIMEOUT_MS || "15000");
const PROBE_MAX = Math.max(1, Number(process.env.PROBE_MAX || "3"));
const DEFAULT_ICE_SERVERS = [
  {
    urls: [
      "stun:stun.cloudflare.com:3478",
      "stun:stun.miwifi.com:3478",
      "stun:stun.sipnet.ru:3478",
      "stun:stun.flashdance.cx:3478",
    ],
  },
];

function loadIceServers() {
  try {
    const path = process.env.MWS_CONFIG || "C:\\moonlight-web-stream\\server\\config.json";
    const cfg = JSON.parse(readFileSync(path, "utf8"));
    const list = cfg && cfg.webrtc && Array.isArray(cfg.webrtc.ice_servers) ? cfg.webrtc.ice_servers : [];
    const out = [];
    for (const s of list) {
      if (!s || !s.urls) continue;
      const urls = Array.isArray(s.urls) ? s.urls.filter(Boolean) : [s.urls];
      if (!urls.length) continue;
      const item = { urls };
      if (s.username) item.username = s.username;
      if (s.credential) item.credential = s.credential;
      out.push(item);
    }
    if (out.length) return out;
  } catch {}
  return DEFAULT_ICE_SERVERS;
}

const PROBE_ICE_SERVERS = loadIceServers();

const decoder = new TextDecoder();
const now = () => Date.now();
const newToken = () => randomBytes(16).toString("hex");
const log = (...a) => console.log(new Date().toISOString(), ...a);

function u16(n) {
  const b = Buffer.alloc(2);
  b.writeUInt16BE(n, 0);
  return b;
}
function mqttString(str) {
  const b = Buffer.from(str, "utf8");
  return Buffer.concat([u16(b.length), b]);
}
function encodeLength(len) {
  const out = [];
  do {
    let d = len % 128;
    len = Math.floor(len / 128);
    if (len > 0) d |= 0x80;
    out.push(d);
  } while (len > 0);
  return Buffer.from(out);
}
function packet(type, flags, body) {
  return new Uint8Array(Buffer.concat([Buffer.from([(type << 4) | flags]), encodeLength(body.length), body]));
}

class MqttClient {
  constructor(url, onMessage) {
    this.url = url;
    this.onMessage = onMessage;
    this.ws = null;
    this.connected = false;
    this.buffer = Buffer.alloc(0);
    this.packetId = 1;
    this.reconnectDelay = 500;
    this.readyPromise = null;
    this.readyResolve = null;
    this.pingTimer = null;
    this.subscribeTopics = [];
    this.connect();
  }

  connect() {
    this.connected = false;
    this.readyPromise = new Promise((resolve) => {
      this.readyResolve = resolve;
    });

    const ws = new WebSocket(this.url, "mqtt");
    this.ws = ws;
    ws.binaryType = "arraybuffer";

    ws.addEventListener("open", () => {
      const clientId = "mws-pc-" + Math.random().toString(36).slice(2, 10);
      const body = Buffer.concat([
        mqttString("MQTT"),
        Buffer.from([4, 2, 0, 60]),
        mqttString(clientId),
      ]);
      ws.send(packet(1, 0, body));
    });

    ws.addEventListener("message", (ev) => {
      this.buffer = Buffer.concat([this.buffer, Buffer.from(ev.data)]);
      this.parse();
    });

    ws.addEventListener("error", () => {});

    ws.addEventListener("close", () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.connected = false;
      if (this.pingTimer) {
        clearInterval(this.pingTimer);
        this.pingTimer = null;
      }
      const delay = this.reconnectDelay;
      this.reconnectDelay = Math.min(this.reconnectDelay * 2, 5000);
      console.error(`[mqtt] connection closed, reconnect in ${delay} ms`);
      setTimeout(() => this.connect(), delay);
    });
  }

  parse() {
    let buf = this.buffer;
    while (buf.length > 1) {
      let mult = 1;
      let len = 0;
      let pos = 1;
      let byte;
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

      const header = buf[0];
      const body = buf.subarray(pos, pos + len);
      buf = buf.subarray(pos + len);
      const type = header >> 4;

      if (type === 2) {
        this.connected = true;
        this.reconnectDelay = 500;
        log("[mqtt] connected");
        for (const topic of this.subscribeTopics) this.subscribe(topic);
        if (this.readyResolve) this.readyResolve();
        if (this.pingTimer) clearInterval(this.pingTimer);
        this.pingTimer = setInterval(() => {
          if (this.ws && this.connected) {
            try {
              this.ws.send(new Uint8Array([0xc0, 0x00]));
            } catch {}
          }
        }, 25000);
      } else if (type === 3) {
        if (body.length < 2) continue;
        const topicLen = (body[0] << 8) | body[1];
        const topic = decoder.decode(body.subarray(2, 2 + topicLen));
        let payload = body.subarray(2 + topicLen);
        const qos = (header >> 1) & 3;
        if (qos > 0) payload = payload.subarray(2);
        this.onMessage(topic, payload);
      }
    }
    this.buffer = buf;
  }

  subscribe(topic) {
    if (!this.subscribeTopics.includes(topic)) this.subscribeTopics.push(topic);
    if (!this.ws || !this.connected) return;
    const id = this.packetId++;
    if (this.packetId > 65535) this.packetId = 1;
    const body = Buffer.concat([u16(id), mqttString(topic), Buffer.from([0])]);
    this.ws.send(packet(8, 2, body));
  }

  async publish(topic, text) {
    await this.readyPromise;
    const body = Buffer.concat([mqttString(topic), Buffer.from(text, "utf8")]);
    const pkt = packet(3, 0, body);
    try {
      this.ws.send(pkt);
    } catch {
      await this.readyPromise;
      this.ws.send(pkt);
    }
  }
}

/* ----------------------------- Очередь ----------------------------- */

const queue = [];
const names = new Map(); // id -> имя гостя
let active = null; // { id, token, startedAt, lastActivity, sessionId }
let vip = null; // { id, token, startedAt, sessionId }

function cleanName(value) {
  if (typeof value !== "string") return "";
  return value
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 24);
}

function nameOf(id) {
  return names.get(id) || "Гость";
}

try {
  const saved = JSON.parse(readFileSync(STATE_FILE, "utf8"));
  if (Array.isArray(saved.queue)) {
    for (const id of saved.queue) if (typeof id === "string" && !queue.includes(id)) queue.push(id);
  }
  if (saved.names && typeof saved.names === "object") {
    for (const [id, name] of Object.entries(saved.names)) {
      const n = cleanName(name);
      if (n) names.set(String(id).slice(0, 80), n);
    }
  }
  if (queue.length) log(`[queue] restored ${queue.length} player(s) from ${STATE_FILE}`);
} catch {}
saveState();

function saveState() {
  try {
    // policy читает локальный сторож ввода (start-bridge.cmd): guest / vip / none.
    const policy = vip ? "vip" : active ? "guest" : "none";
    const savedNames = {};
    for (const id of queue) if (names.has(id)) savedNames[id] = names.get(id);
    if (active && names.has(active.id)) savedNames[active.id] = names.get(active.id);
    writeFileSync(STATE_FILE, JSON.stringify({ queue, policy, names: savedNames }), "utf8");
  } catch (e) {
    console.error("[queue] cannot save state:", e.message);
  }
}

const publish = (msg) => mqtt.publish(TOPIC_RES, JSON.stringify(msg));

function stateFor(id) {
  const pos = queue.indexOf(id);
  let myRole = "none";
  let myToken = null;
  if (active && active.id === id) {
    myRole = "active";
    myToken = active.token;
  } else if (vip && vip.id === id) {
    myRole = "vip";
    myToken = vip.token;
  } else if (pos >= 0) {
    myRole = "queued";
  }
  return {
    queue: queue.slice(),
    position: pos >= 0 ? pos + 1 : 0,
    active: active
      ? {
          id: active.id,
          name: nameOf(active.id),
          remainingSec: Math.max(0, Math.ceil(TURN_SECONDS - (now() - active.startedAt) / 1000)),
          afkRemainingSec: Math.max(0, Math.ceil(AFK_SECONDS - (now() - active.lastActivity) / 1000)),
        }
      : null,
    vipActive: !!vip,
    paused: !!vip && !!queue.length,
    myRole,
    myToken,
    turnSeconds: TURN_SECONDS,
    afkSeconds: AFK_SECONDS,
  };
}

async function cancelStream() {
  try {
    const res = await fetch(TARGET + "/api/host/cancel", {
      method: "POST",
      headers: { [FORWARDED_HEADER]: FORWARDED_USER, "Content-Type": "application/json" },
      body: JSON.stringify({ host_id: HOST_ID }),
    });
    log(`[queue] /api/host/cancel -> ${res.status}`);
  } catch (e) {
    console.error("[queue] cancel failed:", e.message);
  }
}

// Отключает только текущего зрителя (WebRTC-сессию), не закрывая игру на ПК.
async function stopViewer(sessionId) {
  if (!sessionId) {
    log("[queue] stop viewer skipped: no session id");
    return;
  }
  try {
    const res = await fetch(TARGET + "/api/host/stream/webrtc/" + encodeURIComponent(sessionId), {
      method: "DELETE",
      headers: { [FORWARDED_HEADER]: FORWARDED_USER },
    });
    log(`[queue] stop viewer ${sessionId} -> ${res.status}`);
  } catch (e) {
    console.error("[queue] stop viewer failed:", e.message);
  }
}

function extractSessionId(res, path) {
  const loc = res.headers.get("location");
  if (loc) {
    const m = String(loc).match(/\/api\/host\/stream\/webrtc\/([^/?#]+)/);
    if (m) return m[1];
  }
  const m = String(path || "").match(/\/api\/host\/stream\/webrtc\/([^/?#]+)/);
  return m ? m[1] : null;
}

function promote() {
  if (active || vip) return;
  while (queue.length) {
    const id = queue.shift();
    if (id === (active && active.id) || id === (vip && vip.id)) continue;
    active = { id, token: newToken(), startedAt: now(), lastActivity: now(), sessionId: null };
    saveState();
    log(`[queue] turn -> ${nameOf(id)} (${id})`);
    return;
  }
  saveState();
}

async function endActive(reason, requeue = false, skipStop = false) {
  if (!active) return;
  const old = active;
  active = null;
  if (requeue) {
    if (!queue.includes(old.id)) queue.push(old.id);
  }
  saveState();
  // Игра остаётся запущенной: отключаем только зрителя, чтобы следующий в очереди продолжил.
  if (!skipStop) await stopViewer(old.sessionId);
  if (!vip) promote();
}

async function endVip() {
  if (!vip) return;
  vip = null;
  saveState();
  await cancelStream();
  promote();
}

async function handleQueueApi(msg) {
  const url = new URL(msg.path, "http://localhost");
  const action = url.pathname.slice("/api/queue/".length);
  let body = {};
  try {
    body = msg.body ? JSON.parse(Buffer.from(msg.body, "base64").toString("utf8")) : {};
  } catch {}
  const id = typeof body.id === "string" ? body.id.slice(0, 80) : (url.searchParams.get("id") || "").slice(0, 80);
  const token = typeof body.token === "string" ? body.token : "";

  if (action === "state") {
    return { status: 200, body: stateFor(id) };
  }

  if (action === "join") {
    if (!id) return { status: 400, body: { error: "missing id" } };
    const name = cleanName(body.name);
    if (!name) return { status: 400, body: { error: "Введите имя" } };
    names.set(id, name);
    if (!queue.includes(id) && !(active && active.id === id) && !(vip && vip.id === id)) {
      queue.push(id);
      log(`[queue] ${name} (${id}) joined (pos ${queue.length})`);
    }
    promote();
    return { status: 200, body: stateFor(id) };
  }

  if (action === "leave") {
    const i = queue.indexOf(id);
    if (i >= 0) queue.splice(i, 1);
    if (active && (active.token === token || active.id === id)) {
      await endActive("leave", false);
    } else if (vip && (vip.token === token || vip.id === id)) {
      await endVip();
    } else {
      if (!queue.includes(id) && !(active && active.id === id) && !(vip && vip.id === id)) names.delete(id);
      saveState();
    }
    return { status: 200, body: stateFor(id) };
  }

  if (action === "activity") {
    if (active && active.token === token && active.id === id) {
      active.lastActivity = now();
    }
    return { status: 200, body: { ok: true } };
  }

  if (action === "password") {
    const pw = typeof body.password === "string" ? body.password : "";
    const a = Buffer.from(pw);
    const b = Buffer.from(QUEUE_PASSWORD);
    const ok = a.length === b.length && timingSafeEqual(a, b);
    if (!ok) {
      log(`[queue] wrong password from ${id || "unknown"}`);
      return { status: 401, body: { error: "Неверный пароль" } };
    }
    const vipId = id || "vip-" + randomBytes(4).toString("hex");
    const qi = queue.indexOf(vipId);
    if (qi >= 0) queue.splice(qi, 1);
    const oldSessions = new Set();
    if (vip && vip.sessionId) oldSessions.add(vip.sessionId);
    if (active) {
      if (active.sessionId) oldSessions.add(active.sessionId);
      if (!queue.includes(active.id)) queue.push(active.id);
      active = null;
    }
    vip = { id: vipId, token: newToken(), startedAt: now(), sessionId: null };
    saveState();
    // Игру гостя не закрываем: отключаем только зрителей, чтобы VIP подключился к той же игре.
    for (const sid of oldSessions) await stopViewer(sid);
    log(`[queue] VIP access granted to ${vipId} (game stays running)`);
    return { status: 200, body: stateFor(vipId) };
  }

  if (action === "skip") {
    const target = token || id;
    if (active && (active.token === target || active.id === id)) {
      await endActive("skip", true);
      return { status: 200, body: stateFor(id) };
    }
    if (vip && (vip.token === target || vip.id === id)) {
      await endVip();
      return { status: 200, body: stateFor(id) };
    }
    return { status: 403, body: { error: "not your turn" } };
  }

  return { status: 404, body: { error: "unknown queue action" } };
}

setInterval(async () => {
  if (!active) return;
  const elapsed = (now() - active.startedAt) / 1000;
  const idle = (now() - active.lastActivity) / 1000;
  if (elapsed >= TURN_SECONDS) {
    log(`[queue] turn expired for ${active.id}`);
    await endActive("timeout", true);
  } else if (idle >= AFK_SECONDS) {
    log(`[queue] AFK timeout for ${active.id}`);
    await endActive("afk", true);
  }
}, 1000);

/* ----------------------------- Прокси /api ----------------------------- */

const cache = new Map(); // id -> { ts, text }
const inflight = new Set();

function cleanupCache() {
  const cut = now() - 60000;
  for (const [id, entry] of cache) if (entry.ts < cut) cache.delete(id);
}

function filterHeaders(headers) {
  const out = {};
  headers.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (
      ["content-encoding", "content-length", "transfer-encoding", "connection", "keep-alive", "set-cookie"].includes(
        lower,
      )
    ) {
      return;
    }
    out[key] = value;
  });
  return out;
}

function validToken(token) {
  if (!token) return null;
  if (active && active.token === token) return "active";
  if (vip && vip.token === token) return "vip";
  return null;
}

async function handleRequest(msg) {
  if (!msg || typeof msg.id !== "string") return;
  if (cache.has(msg.id)) {
    await mqtt.publish(TOPIC_RES, cache.get(msg.id).text);
    return;
  }
  if (inflight.has(msg.id)) return;
  if (typeof msg.path !== "string" || !msg.path.startsWith("/api/")) {
    await publish({ id: msg.id, error: "forbidden path" });
    return;
  }

  inflight.add(msg.id);
  const started = Date.now();
  const srcHeaders = msg.headers || {};
  let forwardedToken = "";
  for (const key of Object.keys(srcHeaders)) {
    if (key.toLowerCase() === "x-queue-token") forwardedToken = String(srcHeaders[key]);
  }
  const method = (msg.method || "GET").toUpperCase();

  try {
    // Очередь обрабатывается локально в мосте
    if (msg.path.startsWith("/api/queue/")) {
      const result = await handleQueueApi(msg);
      const text = JSON.stringify({
        id: msg.id,
        status: result.status,
        headers: { "content-type": "application/json" },
        body: Buffer.from(JSON.stringify(result.body), "utf8").toString("base64"),
      });
      cache.set(msg.id, { ts: now(), text });
      cleanupCache();
      await mqtt.publish(TOPIC_RES, text);
      log(`${method} ${msg.path} -> ${result.status}`);
      return;
    }

    // Запуск/остановка стрима разрешены только текущему игроку или VIP
    const isStreamControl =
      msg.path.startsWith("/api/host/stream/webrtc") ||
      msg.path.startsWith("/api/host/cancel") ||
      msg.path.startsWith("/api/host/wake");
    if (isStreamControl) {
      const role = validToken(forwardedToken);
      if (!role) {
        const text = JSON.stringify({
          id: msg.id,
          status: 403,
          headers: { "content-type": "application/json" },
          body: Buffer.from(JSON.stringify({ error: "Очередь: сейчас не ваш ход" }), "utf8").toString("base64"),
        });
        cache.set(msg.id, { ts: now(), text });
        cleanupCache();
        await mqtt.publish(TOPIC_RES, text);
        log(`${method} ${msg.path} -> 403 (no queue token)`);
        return;
      }
      if (method === "POST" && msg.path === "/api/host/stream/webrtc") {
        if (role === "active") active.lastActivity = now();
      }
      if (msg.path.startsWith("/api/host/cancel") && role !== "vip") {
        const text = JSON.stringify({
          id: msg.id,
          status: 403,
          headers: { "content-type": "application/json" },
          body: Buffer.from(JSON.stringify({ error: "Закрыть игру может только VIP" }), "utf8").toString("base64"),
        });
        cache.set(msg.id, { ts: now(), text });
        cleanupCache();
        await mqtt.publish(TOPIC_RES, text);
        log(`${method} ${msg.path} -> 403 (guest cannot cancel app)`);
        return;
      }
    }

    const headers = {};
    for (const key of Object.keys(srcHeaders)) {
      const lower = key.toLowerCase();
      if (["content-type", "accept", "accept-language", "link"].includes(lower)) {
        headers[lower] = srcHeaders[key];
      }
    }
    headers["accept-encoding"] = "identity";
    headers[FORWARDED_HEADER] = FORWARDED_USER;
    const body = msg.body ? Buffer.from(msg.body, "base64") : undefined;
    const res = await fetch(TARGET + msg.path, {
      method,
      headers,
      body: method === "GET" || method === "HEAD" ? undefined : body,
      redirect: "manual",
    });
    const outHeaders = filterHeaders(res.headers);
    const ct = (res.headers.get("content-type") || "").toLowerCase();
    const streamResponse = ct.includes("ndjson") || ct.includes("json-stream") || ct.includes("x-ndjson");

    // Запоминаем id WebRTC-сессии, чтобы при смене хода отключить только зрителя.
    if (method === "POST" && msg.path.startsWith("/api/host/stream/webrtc")) {
      const postRole = validToken(forwardedToken);
      const sid = res.ok ? extractSessionId(res, msg.path) : null;
      if (sid && postRole === "active" && active) {
        active.sessionId = sid;
        log(`[queue] stream session ${sid} (active)`);
      } else if (sid && postRole === "vip" && vip) {
        vip.sessionId = sid;
        log(`[queue] stream session ${sid} (vip)`);
      }
    }

    // Отслеживаем завершение стрима, чтобы сразу передать ход следующему
    if (method === "DELETE" && msg.path.startsWith("/api/host/stream/webrtc")) {
      const role = validToken(forwardedToken);
      if (role === "active") {
        log(`[queue] active player ${active.id} closed stream`);
        await endActive("exit", false, true);
      } else if (role === "vip") {
        log(`[queue] VIP ${vip.id} closed stream`);
        await endVip();
      }
    }

    if (streamResponse && res.body) {
      await publish({
        id: msg.id,
        status: res.status,
        statusText: res.statusText,
        headers: outHeaders,
        stream: true,
      });
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let lineBuf = "";
      let chunks = 0;
      const emitLine = async (line) => {
        if (!line.trim()) return;
        chunks++;
        await publish({ id: msg.id, chunkText: line + "\n" });
      };
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        lineBuf += dec.decode(value, { stream: true });
        let idx;
        while ((idx = lineBuf.indexOf("\n")) >= 0) {
          const line = lineBuf.slice(0, idx);
          lineBuf = lineBuf.slice(idx + 1);
          await emitLine(line);
        }
      }
      lineBuf += dec.decode();
      await emitLine(lineBuf);
      await publish({ id: msg.id, done: true });
      log(`${method} ${msg.path} -> stream ${res.status} (${chunks} lines, ${Date.now() - started} ms)`);
    } else {
      const ab = Buffer.from(await res.arrayBuffer());
      const text = JSON.stringify({
        id: msg.id,
        status: res.status,
        statusText: res.statusText,
        headers: outHeaders,
        body: ab.toString("base64"),
      });
      cache.set(msg.id, { ts: now(), text });
      cleanupCache();
      await mqtt.publish(TOPIC_RES, text);
      log(`${method} ${msg.path} -> ${res.status} (${ab.length} B, ${Date.now() - started} ms)`);
    }
  } catch (err) {
    const text = JSON.stringify({ id: msg.id, error: String(err && err.message ? err.message : err) });
    cache.set(msg.id, { ts: now(), text });
    cleanupCache();
    await mqtt.publish(TOPIC_RES, text);
    console.error(`${new Date().toISOString()} ${method} ${msg.path} -> ERROR ${JSON.parse(text).error}`);
  } finally {
    inflight.delete(msg.id);
  }
}

/* ----------------------- Проверка WebRTC до очереди ----------------------- */
// Лёгкий WebRTC-пир на ПК (werift, без игры и без MWS): гость через MQTT
// обменивается offer/answer/candidates и открывает DataChannel. Если канал
// открылся — прямое P2P-соединение с ПК из сети гостя работает.

const probes = new Map(); // id -> { pc, timer, finished, remoteSet, pendingCandidates }

function publishProbe(msg) {
  return mqtt.publish(TOPIC_PROBE_RES, JSON.stringify(msg));
}

function closeProbe(id) {
  const s = probes.get(id);
  if (!s) return;
  probes.delete(id);
  clearTimeout(s.timer);
  try {
    s.pc.close();
  } catch {}
}

async function failProbe(id, reason) {
  const s = probes.get(id);
  if (!s || s.finished) return;
  s.finished = true;
  closeProbe(id);
  log(`[probe] ${id} failed: ${reason}`);
  try {
    await publishProbe({ id, kind: "result", ok: false, error: reason });
  } catch {}
}

async function addProbeCandidate(id, candidate) {
  const s = probes.get(id);
  if (!s || s.finished || !candidate) return;
  if (!s.remoteSet) {
    s.pendingCandidates.push(candidate);
    return;
  }
  try {
    await s.pc.addIceCandidate(candidate);
  } catch (e) {
    log(`[probe] ${id} candidate error: ${e && e.message ? e.message : e}`);
  }
}

async function handleProbeMessage(payload) {
  let m;
  try {
    m = JSON.parse(decoder.decode(payload));
  } catch {
    return;
  }
  if (!m || typeof m.id !== "string" || !m.id || m.id.length > 100) return;
  const id = m.id;

  if (m.kind === "hello") {
    await publishProbe({ id, kind: "config", iceServers: PROBE_ICE_SERVERS, timeoutMs: PROBE_TIMEOUT_MS });
    return;
  }
  if (m.kind === "cancel" || m.kind === "bye") {
    closeProbe(id);
    return;
  }
  if (m.kind === "candidate") {
    await addProbeCandidate(id, m.candidate);
    return;
  }
  if (m.kind !== "offer") return;
  if (typeof m.sdp !== "string" || m.sdp.length > 30000) return;
  if (probes.has(id)) return;
  if (probes.size >= PROBE_MAX) {
    await publishProbe({ id, kind: "result", ok: false, error: "busy" });
    return;
  }

  let pc;
  try {
    pc = new RTCPeerConnection({ iceServers: PROBE_ICE_SERVERS });
  } catch {
    await publishProbe({ id, kind: "result", ok: false, error: "unavailable" });
    return;
  }

  const s = { pc, timer: null, finished: false, remoteSet: false, pendingCandidates: [] };
  probes.set(id, s);
  s.timer = setTimeout(() => {
    failProbe(id, "timeout").catch(() => {});
  }, PROBE_TIMEOUT_MS);

  pc.onicecandidate = (e) => {
    const c = e.candidate;
    if (!c || s.finished) return;
    let json;
    try {
      json = typeof c.toJSON === "function" ? c.toJSON() : c;
    } catch {
      json = c;
    }
    publishProbe({ id, kind: "candidate", candidate: json }).catch(() => {});
  };

  pc.ondatachannel = (e) => {
    const dc = e.channel;
    dc.onmessage = () => {
      try {
        dc.send("pong");
      } catch {}
    };
    try {
      dc.stateChanged.subscribe((state) => {
        if (state === "open" && !s.finished) {
          log(`[probe] ${id} connected`);
          publishProbe({ id, kind: "result", ok: true }).catch(() => {});
        }
      });
    } catch {}
  };

  pc.connectionStateChange.subscribe((state) => {
    if (s.finished) return;
    if (state === "failed") failProbe(id, "failed").catch(() => {});
  });

  try {
    await pc.setRemoteDescription({ type: "offer", sdp: m.sdp });
    s.remoteSet = true;
    const pending = s.pendingCandidates.splice(0);
    for (const c of pending) {
      try {
        await pc.addIceCandidate(c);
      } catch {}
    }
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    if (s.finished) return;
    await publishProbe({ id, kind: "answer", sdp: pc.localDescription.sdp });
  } catch {
    await failProbe(id, "offer-failed");
  }
}

const mqtt = new MqttClient(MQTT_URL, (topic, payload) => {
  if (topic === TOPIC_PROBE_REQ) {
    handleProbeMessage(payload).catch((err) => console.error("[probe] handler error:", err));
    return;
  }
  if (topic !== TOPIC_REQ) return;
  let msg;
  try {
    msg = JSON.parse(decoder.decode(payload));
  } catch {
    return;
  }
  handleRequest(msg).catch((err) => console.error("[bridge] handler error:", err));
});

mqtt.subscribe(TOPIC_REQ);
mqtt.subscribe(TOPIC_PROBE_REQ);
log("Moonlight Web Stream MQTT bridge + queue");
log("  target :", TARGET, "| forwarded user:", FORWARDED_USER);
log("  topic  :", TOPIC_BASE);
log("  queue  : turn", TURN_SECONDS, "s, AFK", AFK_SECONDS, "s, password:", QUEUE_PASSWORD);
log("  probe  : timeout", PROBE_TIMEOUT_MS, "ms, max", PROBE_MAX, "| ice:", JSON.stringify(PROBE_ICE_SERVERS));
