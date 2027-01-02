#!/usr/bin/env node
/*
 * MQTT-мост и очередь для Moonlight Web Stream (без туннеля).
 *
 * 1. Проксирует /api/* со статического сайта (Netlify) на локальный
 *    web-server.exe с заголовком X-Forwarded-User (вход без PIN).
 * 2. Управляет очередью игроков: ход 5/10/15 минут (по умолчанию 10), AFK 60 секунд;
 *    пароль (QUEUE_PASSWORD) даёт админ-вход вне очереди и без таймера.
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
const TOPIC_QUEUE = TOPIC_BASE + "/queue";
const TARGET = (process.env.MWS_TARGET || "http://127.0.0.1:8080").replace(/\/+$/, "");
const FORWARDED_HEADER = process.env.MWS_FORWARDED_HEADER || "X-Forwarded-User";
const FORWARDED_USER = process.env.MWS_FORWARDED_USER || "keks";
const HOST_ID = Number(process.env.MWS_HOST_ID || "1317501");

const QUEUE_PASSWORD = process.env.QUEUE_PASSWORD || "keks2026";
const TURN_OPTIONS = [300, 600, 900];
const TURN_SECONDS = Number(process.env.TURN_SECONDS || "600"); // длительность по умолчанию
const AFK_SECONDS = Number(process.env.AFK_SECONDS || "60");
const STATE_FILE = process.env.QUEUE_STATE_FILE || join(dirname(fileURLToPath(import.meta.url)), "queue-state.json");
const SNAPSHOT_EVERY_MS = Math.max(2000, Number(process.env.QUEUE_SNAPSHOT_EVERY_MS || "10000"));
const SNAPSHOT_TTL_MS = Math.max(SNAPSHOT_EVERY_MS * 2, Number(process.env.QUEUE_SNAPSHOT_TTL_MS || "35000"));
const MQTT_PING_MS = 25000;
const MQTT_WATCHDOG_MS = 45000;

// Проверка WebRTC-соединения «браузер гостя ↔ ПК» до постановки в очередь.
const PROBE_TIMEOUT_MS = Number(process.env.PROBE_TIMEOUT_MS || "25000");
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
  constructor(url, onMessage, onReady) {
    this.url = url;
    this.onMessage = onMessage;
    this.onReady = onReady || null;
    this.ws = null;
    this.connected = false;
    this.ready = false;
    this.buffer = Buffer.alloc(0);
    this.packetId = 1;
    this.reconnectDelay = 500;
    this.reconnectTimer = null;
    this.readyPromise = null;
    this.readyResolve = null;
    this.readyReject = null;
    this.pingTimer = null;
    this.lastRecvAt = 0;
    this.closed = false;
    this.subscribeTopics = [];
    this.connSubs = new Set();
    this.pendingSubs = new Map(); // packetId -> topic, ждём SUBACK
    this.watchdogTimer = setInterval(() => {
      if (this.ws && Date.now() - this.lastRecvAt > MQTT_WATCHDOG_MS) {
        this.drop(this.ws, "watchdog");
      }
    }, 5000);
    this.connect();
  }

  connect() {
    if (this.closed) return;
    this.connected = false;
    this.ready = false;
    this.buffer = Buffer.alloc(0);
    this.connSubs = new Set();
    this.pendingSubs = new Map();
    this.readyPromise = new Promise((resolve, reject) => {
      this.readyResolve = resolve;
      this.readyReject = reject;
    });
    this.readyPromise.catch(() => {});

    let ws;
    try {
      ws = new WebSocket(this.url, "mqtt");
    } catch (e) {
      this.rejectReady(e);
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;
    ws.binaryType = "arraybuffer";

    ws.addEventListener("open", () => {
      if (this.ws !== ws) return;
      this.lastRecvAt = Date.now();
      const clientId = "mws-pc-" + Math.random().toString(36).slice(2, 10);
      const body = Buffer.concat([
        mqttString("MQTT"),
        Buffer.from([4, 2, 0, 60]),
        mqttString(clientId),
      ]);
      try {
        ws.send(packet(1, 0, body));
      } catch {
        this.drop(ws, "connect-send-failed");
      }
    });

    ws.addEventListener("message", (ev) => {
      if (this.ws !== ws) return;
      this.lastRecvAt = Date.now();
      this.buffer = Buffer.concat([this.buffer, Buffer.from(ev.data)]);
      this.parse();
    });

    ws.addEventListener("error", () => {});

    ws.addEventListener("close", () => {
      this.drop(ws, "closed");
    });
  }

  rejectReady(err) {
    if (!this.readyReject) return;
    const reject = this.readyReject;
    this.readyResolve = null;
    this.readyReject = null;
    reject(err);
  }

  drop(ws, reason) {
    if (!ws || this.ws !== ws) return;
    this.ws = null;
    this.connected = false;
    this.ready = false;
    this.buffer = Buffer.alloc(0);
    this.connSubs.clear();
    this.pendingSubs.clear();
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    this.rejectReady(new Error(`MQTT disconnected (${reason})`));
    try {
      ws.close();
    } catch {}
    if (this.closed) return;
    const delay = this.reconnectDelay;
    this.reconnectDelay = Math.min(this.reconnectDelay * 2, 5000);
    console.error(`[mqtt] disconnected (${reason}), reconnect in ${delay} ms`);
    this.scheduleReconnect(delay);
  }

  scheduleReconnect(delay) {
    if (this.closed || this.reconnectTimer) return;
    const wait = typeof delay === "number" ? delay : this.reconnectDelay;
    if (typeof delay !== "number") this.reconnectDelay = Math.min(this.reconnectDelay * 2, 5000);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.ws) this.connect();
    }, wait);
  }

  sendSubscribe(topic) {
    if (!this.ws || !this.connected || this.connSubs.has(topic)) return;
    const id = this.packetId++;
    if (this.packetId > 65535) this.packetId = 1;
    this.connSubs.add(topic);
    this.pendingSubs.set(id, topic);
    const body = Buffer.concat([u16(id), mqttString(topic), Buffer.from([0])]);
    try {
      this.ws.send(packet(8, 2, body));
    } catch {
      this.drop(this.ws, "subscribe-send-failed");
    }
  }

  maybeReady() {
    if (!this.connected || this.ready || this.pendingSubs.size > 0 || !this.readyResolve) return;
    this.ready = true;
    const resolve = this.readyResolve;
    this.readyResolve = null;
    this.readyReject = null;
    log(`[mqtt] subscriptions ready (${this.connSubs.size})`);
    resolve();
    if (this.onReady) {
      try {
        this.onReady();
      } catch (e) {
        console.error("[mqtt] onReady error:", e && e.message ? e.message : e);
      }
    }
  }

  parse() {
    const ws = this.ws;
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
        const rc = body.length >= 2 ? body[1] : -1;
        if (rc !== 0) {
          this.drop(ws, "connack-" + rc);
          return;
        }
        this.connected = true;
        this.reconnectDelay = 500;
        log("[mqtt] connected");
        for (const topic of this.subscribeTopics) this.sendSubscribe(topic);
        if (this.ws !== ws) return;
        if (this.pingTimer) clearInterval(this.pingTimer);
        this.pingTimer = setInterval(() => {
          if (this.ws === ws && this.connected) {
            try {
              ws.send(new Uint8Array([0xc0, 0x00]));
            } catch {
              this.drop(ws, "ping-send-failed");
            }
          }
        }, MQTT_PING_MS);
        this.maybeReady();
      } else if (type === 9) {
        if (body.length < 3) {
          this.drop(ws, "bad-suback");
          return;
        }
        const pid = body.readUInt16BE(0);
        let failed = false;
        for (let i = 2; i < body.length; i++) {
          if (body[i] === 0x80) failed = true;
        }
        if (failed) {
          this.drop(ws, "suback-failed");
          return;
        }
        this.pendingSubs.delete(pid);
        this.maybeReady();
      } else if (type === 3) {
        if (body.length < 2) continue;
        const topicLen = (body[0] << 8) | body[1];
        const topic = decoder.decode(body.subarray(2, 2 + topicLen));
        let payload = body.subarray(2 + topicLen);
        const qos = (header >> 1) & 3;
        if (qos > 0) payload = payload.subarray(2);
        this.onMessage(topic, payload);
        if (this.ws !== ws) return;
      }
    }
    if (this.ws === ws) this.buffer = buf;
  }

  subscribe(topic) {
    if (!this.subscribeTopics.includes(topic)) this.subscribeTopics.push(topic);
    if (this.connected) this.sendSubscribe(topic);
  }

  isReady() {
    return !!(this.ready && this.connected && this.ws);
  }

  async publish(topic, text, opts) {
    await this.readyPromise;
    const ws = this.ws;
    if (!ws || !this.connected) throw new Error("MQTT not connected");
    const flags = opts && opts.retain ? 1 : 0;
    const body = Buffer.concat([mqttString(topic), Buffer.from(text, "utf8")]);
    try {
      ws.send(packet(3, flags, body));
    } catch (e) {
      this.drop(ws, "send-failed");
      throw e;
    }
  }

  close() {
    this.closed = true;
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const ws = this.ws;
    this.ws = null;
    this.connected = false;
    this.ready = false;
    this.rejectReady(new Error("MQTT client closed"));
    if (ws) {
      try {
        ws.close();
      } catch {}
    }
  }
}

/* ----------------------------- Очередь ----------------------------- */

let mqtt = null; // MQTT-клиент создаётся в конце файла
const queue = [];
const names = new Map(); // id -> имя гостя
const publicIds = new Map(); // id -> анонимный публичный id (для retained-снимка)
const turnSecondsById = new Map(); // id -> выбранная длительность хода (сек)
let active = null; // { id, token, marker, startedAt, lastActivity, sessionId, turnSeconds }
let admin = null; // { id, token, marker, startedAt, sessionId }
let snapshotSeq = 0;
let snapshotTimer = null;
let snapshotLastAt = 0;
let shuttingDown = false;

const newMarker = () => randomBytes(6).toString("hex");
const newPublicId = () => "a-" + randomBytes(6).toString("hex");

function cleanPublicId(value) {
  if (typeof value !== "string") return "";
  const v = value.trim();
  return /^[A-Za-z0-9_-]{4,40}$/.test(v) ? v : "";
}

function ensurePublicId(id, preferred) {
  const wanted = cleanPublicId(preferred);
  let pid = wanted || publicIds.get(id) || newPublicId();
  for (const [otherId, otherPid] of publicIds) {
    if (otherId !== id && otherPid === pid) {
      pid = newPublicId();
      break;
    }
  }
  publicIds.set(id, pid);
  return pid;
}

function cleanName(value) {
  if (typeof value !== "string") return "";
  return value
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 24);
}

function cleanTurnSeconds(value) {
  const n = Number(value);
  return TURN_OPTIONS.includes(n) ? n : TURN_SECONDS;
}

function turnSecondsFor(id) {
  return turnSecondsById.get(id) || TURN_SECONDS;
}

function nameOf(id) {
  return names.get(id) || "Гость";
}

// Публичный снимок очереди для retained-топика. Без токенов, личных id и имён
// кроме ника активного гостя (он и так показывается в интерфейсе).
function publicState() {
  const t = now();
  return {
    v: 1,
    seq: ++snapshotSeq,
    now: t,
    expiresAt: t + SNAPSHOT_TTL_MS,
    queue: queue.map((id) => ensurePublicId(id)),
    active: active
      ? {
          id: ensurePublicId(active.id),
          name: nameOf(active.id),
          marker: active.marker,
          turnSeconds: active.turnSeconds,
          turnEndsAt: active.startedAt + active.turnSeconds * 1000,
          afkEndsAt: active.lastActivity + AFK_SECONDS * 1000,
        }
      : null,
    adminActive: !!admin,
    adminId: admin ? ensurePublicId(admin.id) : null,
    adminMarker: admin ? admin.marker : null,
    // Совместимость со старым сайтом до выкладки новой версии.
    vipActive: !!admin,
    vipId: admin ? ensurePublicId(admin.id) : null,
    vipMarker: admin ? admin.marker : null,
    turnSeconds: TURN_SECONDS,
    turnOptions: TURN_OPTIONS,
    afkSeconds: AFK_SECONDS,
  };
}

async function publishSnapshot() {
  if (!mqtt || shuttingDown || !mqtt.isReady()) return;
  try {
    await mqtt.publish(TOPIC_QUEUE, JSON.stringify(publicState()), { retain: true });
    snapshotLastAt = now();
  } catch (e) {
    console.error("[queue] snapshot publish failed:", e && e.message ? e.message : e);
    if (!snapshotTimer && !shuttingDown) {
      snapshotTimer = setTimeout(() => {
        snapshotTimer = null;
        scheduleSnapshot(0);
      }, 2000);
    }
  }
}

function scheduleSnapshot(delay) {
  if (!mqtt || shuttingDown || snapshotTimer) return;
  const wait = typeof delay === "number" ? Math.max(0, delay) : Math.max(0, 250 - (now() - snapshotLastAt));
  snapshotTimer = setTimeout(() => {
    snapshotTimer = null;
    publishSnapshot();
  }, wait);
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
  if (saved.publicIds && typeof saved.publicIds === "object") {
    for (const [id, pub] of Object.entries(saved.publicIds)) {
      const pid = cleanPublicId(pub);
      const key = String(id).slice(0, 80);
      if (pid && queue.includes(key)) publicIds.set(key, pid);
    }
  }
  if (saved.turnSeconds && typeof saved.turnSeconds === "object") {
    for (const [id, seconds] of Object.entries(saved.turnSeconds)) {
      const key = String(id).slice(0, 80);
      const sec = Number(seconds);
      if (queue.includes(key) && TURN_OPTIONS.includes(sec)) turnSecondsById.set(key, sec);
    }
  }
  for (const id of queue) ensurePublicId(id);
  if (queue.length) log(`[queue] restored ${queue.length} player(s) from ${STATE_FILE}`);
} catch {}
promote();

function saveState() {
  try {
    // policy читает локальный сторож ввода (start-bridge.cmd): guest / admin / none.
    const policy = admin ? "admin" : active ? "guest" : "none";
    const savedNames = {};
    for (const id of queue) if (names.has(id)) savedNames[id] = names.get(id);
    if (active && names.has(active.id)) savedNames[active.id] = names.get(active.id);
    const savedPublic = {};
    for (const id of queue) savedPublic[id] = ensurePublicId(id);
    const savedTurns = {};
    for (const id of queue) if (turnSecondsById.has(id)) savedTurns[id] = turnSecondsById.get(id);
    writeFileSync(
      STATE_FILE,
      JSON.stringify({ queue, policy, names: savedNames, publicIds: savedPublic, turnSeconds: savedTurns }),
      "utf8",
    );
  } catch (e) {
    console.error("[queue] cannot save state:", e.message);
  }
  scheduleSnapshot();
}

const publish = (msg) => mqtt.publish(TOPIC_RES, JSON.stringify(msg));

function stateFor(id) {
  const pos = queue.indexOf(id);
  let myRole = "none";
  let myToken = null;
  let myMarker = null;
  if (active && active.id === id) {
    myRole = "active";
    myToken = active.token;
    myMarker = active.marker;
  } else if (admin && admin.id === id) {
    myRole = "admin";
    myToken = admin.token;
    myMarker = admin.marker;
  } else if (pos >= 0) {
    myRole = "queued";
  }
  return {
    // Поля для совместимости со старым сайтом, который ещё может быть на Netlify.
    // Новый клиент берёт публичное состояние из retained-снимка TOPIC_QUEUE.
    queue: queue.slice(),
    position: pos >= 0 ? pos + 1 : 0,
    active: active
      ? {
          id: active.id,
          name: nameOf(active.id),
          remainingSec: Math.max(0, Math.ceil(active.turnSeconds - (now() - active.startedAt) / 1000)),
          afkRemainingSec: Math.max(0, Math.ceil(AFK_SECONDS - (now() - active.lastActivity) / 1000)),
        }
      : null,
    adminActive: !!admin,
    vipActive: !!admin, // совместимость со старым сайтом
    paused: !!admin && !!queue.length,
    myRole,
    myToken,
    myMarker,
    myPublicId: publicIds.get(id) || null,
    turnSeconds: TURN_SECONDS,
    myTurnSeconds: active && active.id === id ? active.turnSeconds : turnSecondsFor(id),
    turnOptions: TURN_OPTIONS,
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
  if (active || admin) return;
  while (queue.length) {
    const id = queue.shift();
    if (!id) continue;
    active = {
      id,
      token: newToken(),
      marker: newMarker(),
      startedAt: now(),
      lastActivity: now(),
      sessionId: null,
      turnSeconds: turnSecondsFor(id),
    };
    ensurePublicId(id);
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
    ensurePublicId(old.id);
  } else {
    names.delete(old.id);
    publicIds.delete(old.id);
    turnSecondsById.delete(old.id);
  }
  saveState();
  // Игра остаётся запущенной: отключаем только зрителя, чтобы следующий в очереди продолжил.
  if (!skipStop) await stopViewer(old.sessionId);
  if (!admin) promote();
}

async function endAdmin() {
  if (!admin) return;
  const old = admin;
  admin = null;
  names.delete(old.id);
  publicIds.delete(old.id);
  turnSecondsById.delete(old.id);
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
    ensurePublicId(id, body.pub);
    const hasTurnChoice = typeof body.turnSeconds !== "undefined" && body.turnSeconds !== null;
    const wasQueued = queue.includes(id);
    if (!wasQueued && !(active && active.id === id) && !(admin && admin.id === id)) {
      turnSecondsById.set(id, hasTurnChoice ? cleanTurnSeconds(body.turnSeconds) : turnSecondsFor(id));
      queue.push(id);
      log(`[queue] ${name} (${id}) joined (pos ${queue.length}, turn ${turnSecondsFor(id)}s)`);
    } else if (wasQueued && hasTurnChoice) {
      // Гость уже в очереди (например, перезагрузил страницу) — обновляем выбор длительности.
      turnSecondsById.set(id, cleanTurnSeconds(body.turnSeconds));
    }
    // promote() сам сохранит состояние, если очередь была пуста; иначе сохраняем здесь.
    if (active || admin) saveState();
    promote();
    return { status: 200, body: stateFor(id) };
  }

  if (action === "leave") {
    const i = queue.indexOf(id);
    if (i >= 0) {
      queue.splice(i, 1);
      turnSecondsById.delete(id);
    }
    if (active && (active.token === token || active.id === id)) {
      await endActive("leave", false);
    } else if (admin && (admin.token === token || admin.id === id)) {
      await endAdmin();
    } else {
      if (!queue.includes(id) && !(active && active.id === id) && !(admin && admin.id === id)) {
        names.delete(id);
        publicIds.delete(id);
        turnSecondsById.delete(id);
      }
      saveState();
    }
    return { status: 200, body: stateFor(id) };
  }

  if (action === "activity") {
    if (active && active.token === token && active.id === id) {
      active.lastActivity = now();
      scheduleSnapshot();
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
    const adminId = id || "admin-" + randomBytes(4).toString("hex");
    ensurePublicId(adminId, body.pub);
    const qi = queue.indexOf(adminId);
    if (qi >= 0) {
      queue.splice(qi, 1);
      turnSecondsById.delete(adminId);
    }
    const oldSessions = new Set();
    if (admin) {
      if (admin.sessionId) oldSessions.add(admin.sessionId);
      if (admin.id !== adminId) {
        names.delete(admin.id);
        publicIds.delete(admin.id);
      }
    }
    if (active) {
      if (active.sessionId) oldSessions.add(active.sessionId);
      if (active.id !== adminId && !queue.includes(active.id)) queue.push(active.id);
      active = null;
    }
    admin = { id: adminId, token: newToken(), marker: newMarker(), startedAt: now(), sessionId: null };
    saveState();
    // Игру гостя не закрываем: отключаем только зрителей, чтобы администратор подключился к той же игре.
    for (const sid of oldSessions) await stopViewer(sid);
    log(`[queue] admin access granted to ${adminId} (game stays running)`);
    return { status: 200, body: stateFor(adminId) };
  }

  if (action === "skip") {
    const target = token || id;
    if (active && (active.token === target || active.id === id)) {
      await endActive("skip", true);
      return { status: 200, body: stateFor(id) };
    }
    if (admin && (admin.token === target || admin.id === id)) {
      await endAdmin();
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
  if (elapsed >= active.turnSeconds) {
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
  if (admin && admin.token === token) return "admin";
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

    // Запуск/остановка стрима разрешены только текущему игроку или администратору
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
        if (role === "active" && active) {
          active.lastActivity = now();
          scheduleSnapshot();
        }
      }
      if (msg.path.startsWith("/api/host/cancel") && role !== "admin") {
        const text = JSON.stringify({
          id: msg.id,
          status: 403,
          headers: { "content-type": "application/json" },
          body: Buffer.from(JSON.stringify({ error: "Закрыть игру может только администратор" }), "utf8").toString("base64"),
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
      } else if (sid && postRole === "admin" && admin) {
        admin.sessionId = sid;
        log(`[queue] stream session ${sid} (admin)`);
      }
    }

    // Отслеживаем завершение стрима, чтобы сразу передать ход следующему
    if (method === "DELETE" && msg.path.startsWith("/api/host/stream/webrtc")) {
      const role = validToken(forwardedToken);
      if (role === "active") {
        log(`[queue] active player ${active.id} closed stream`);
        await endActive("exit", false, true);
      } else if (role === "admin") {
        log(`[queue] admin ${admin.id} closed stream`);
        await endAdmin();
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
        // seq позволяет браузеру заметить потерю/перестановку чанка и прервать стрим.
        await publish({ id: msg.id, chunkText: line + "\n", seq: chunks++ });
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
      await publish({ id: msg.id, done: true, seq: chunks });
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

const probes = new Map(); // id -> { pc, timer, finished, remoteSet, pendingCandidates, answerSdp }

function publishProbe(msg) {
  return mqtt.publish(TOPIC_PROBE_RES, JSON.stringify(msg));
}

function createProbeSession(id) {
  const s = {
    id,
    pc: null,
    timer: null,
    finished: false,
    remoteSet: false,
    pendingCandidates: [],
    answerSdp: null,
  };
  s.timer = setTimeout(() => {
    failProbe(id, "timeout").catch(() => {});
  }, PROBE_TIMEOUT_MS);
  probes.set(id, s);
  return s;
}

function closeProbe(id) {
  const s = probes.get(id);
  if (!s) return;
  probes.delete(id);
  clearTimeout(s.timer);
  if (s.pc) {
    try {
      s.pc.close();
    } catch {}
  }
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

async function succeedProbe(id) {
  const s = probes.get(id);
  if (!s || s.finished) return;
  s.finished = true;
  log(`[probe] ${id} connected`);
  closeProbe(id);
  try {
    await publishProbe({ id, kind: "result", ok: true });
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
    const existing = probes.get(id);
    if (!existing) {
      if (probes.size >= PROBE_MAX) {
        await publishProbe({ id, kind: "result", ok: false, error: "busy" });
        return;
      }
      createProbeSession(id);
    }
    // Повторный hello (потерялся config) не создаёт новую сессию и не сбрасывает её таймер.
    await publishProbe({ id, kind: "config", iceServers: PROBE_ICE_SERVERS, timeoutMs: PROBE_TIMEOUT_MS });
    if (existing && existing.answerSdp) {
      await publishProbe({ id, kind: "answer", sdp: existing.answerSdp });
    }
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

  let s = probes.get(id);
  if (!s) {
    if (probes.size >= PROBE_MAX) {
      await publishProbe({ id, kind: "result", ok: false, error: "busy" });
      return;
    }
    s = createProbeSession(id);
  }
  if (s.pc) {
    // Повторный offer (например, после повтора hello): просто повторяем готовый answer.
    if (s.answerSdp) await publishProbe({ id, kind: "answer", sdp: s.answerSdp });
    return;
  }

  let pc;
  try {
    pc = new RTCPeerConnection({ iceServers: PROBE_ICE_SERVERS });
  } catch {
    await failProbe(id, "unavailable");
    return;
  }
  s.pc = pc;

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
        if (state === "open" && !s.finished && probes.get(id) === s) {
          succeedProbe(id).catch(() => {});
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
    if (s.finished || probes.get(id) !== s) return;
    s.remoteSet = true;
    const pending = s.pendingCandidates.splice(0);
    for (const c of pending) {
      try {
        await pc.addIceCandidate(c);
      } catch {}
    }
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    if (s.finished || probes.get(id) !== s) return;
    const sdp = pc.localDescription.sdp;
    s.answerSdp = sdp;
    await publishProbe({ id, kind: "answer", sdp });
  } catch {
    if (!s.finished) await failProbe(id, "offer-failed");
  }
}

mqtt = new MqttClient(
  MQTT_URL,
  (topic, payload) => {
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
  },
  () => scheduleSnapshot(0),
);

mqtt.subscribe(TOPIC_REQ);
mqtt.subscribe(TOPIC_PROBE_REQ);

// Периодический retained-снимок: обновляет часы клиентов и не даёт снимку «протухнуть».
setInterval(() => {
  if (mqtt.isReady()) publishSnapshot();
}, SNAPSHOT_EVERY_MS);

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  if (snapshotTimer) {
    clearTimeout(snapshotTimer);
    snapshotTimer = null;
  }
  log(`[bridge] ${signal}: clearing queue snapshot and stopping`);
  try {
    if (mqtt.isReady()) {
      await Promise.race([
        mqtt.publish(TOPIC_QUEUE, "", { retain: true }),
        new Promise((resolve) => setTimeout(resolve, 1500)),
      ]);
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
  } catch {}
  try {
    mqtt.close();
  } catch {}
  process.exit(0);
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
if (process.platform === "win32") process.on("SIGBREAK", () => shutdown("SIGBREAK"));

log("Moonlight Web Stream MQTT bridge + queue");
log("  target :", TARGET, "| forwarded user:", FORWARDED_USER);
log("  topic  :", TOPIC_BASE);
log("  queue  : turn", TURN_SECONDS, "s, AFK", AFK_SECONDS, "s, password:", QUEUE_PASSWORD);
log("  queue push:", TOPIC_QUEUE, "every", SNAPSHOT_EVERY_MS, "ms, ttl", SNAPSHOT_TTL_MS, "ms");
log("  probe  : timeout", PROBE_TIMEOUT_MS, "ms, max", PROBE_MAX, "| ice:", JSON.stringify(PROBE_ICE_SERVERS));
