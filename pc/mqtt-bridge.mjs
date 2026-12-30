#!/usr/bin/env node
/*
 * MQTT-мост между статическим сайтом (Netlify) и локальным сервером
 * Moonlight Web Stream (web-server.exe), без туннеля.
 *
 * Получает /api/* через публичный MQTT-брокер (WSS), пересылает на
 * http://127.0.0.1:8080 с заголовком X-Forwarded-User (авто-вход без PIN)
 * и публикует ответ (включая NDJSON-поток WebRTC-сигналинга) обратно.
 * Запуск: node pc/mqtt-bridge.mjs
 */

const MQTT_URL = process.env.MQTT_URL || "wss://broker.hivemq.com:8884/mqtt";
const TOPIC_BASE = process.env.MQTT_TOPIC_BASE || "keksplay/mws/afh0t0246be8kgn90nynfyw8mm";
const TOPIC_REQ = TOPIC_BASE + "/req";
const TOPIC_RES = TOPIC_BASE + "/res";
const TARGET = (process.env.MWS_TARGET || "http://127.0.0.1:8080").replace(/\/+$/, "");
const FORWARDED_HEADER = process.env.MWS_FORWARDED_HEADER || "X-Forwarded-User";
const FORWARDED_USER = process.env.MWS_FORWARDED_USER || "keks";

const decoder = new TextDecoder();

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
        console.log("[mqtt] connected");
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

const cache = new Map(); // id -> { ts, text }
const inflight = new Set();

function cleanupCache() {
  const now = Date.now();
  for (const [id, entry] of cache) {
    if (now - entry.ts > 60000) cache.delete(id);
  }
}

const publish = (msg) => mqtt.publish(TOPIC_RES, JSON.stringify(msg));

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
  try {
    const headers = {};
    const src = msg.headers || {};
    for (const key of Object.keys(src)) {
      const lower = key.toLowerCase();
      if (["content-type", "accept", "accept-language", "link"].includes(lower)) {
        headers[lower] = src[key];
      }
    }
    headers["accept-encoding"] = "identity";
    headers[FORWARDED_HEADER] = FORWARDED_USER;
    const body = msg.body ? Buffer.from(msg.body, "base64") : undefined;
    const res = await fetch(TARGET + msg.path, {
      method: msg.method || "GET",
      headers,
      body: msg.method === "GET" || msg.method === "HEAD" ? undefined : body,
      redirect: "manual",
    });
    const outHeaders = filterHeaders(res.headers);
    const ct = (res.headers.get("content-type") || "").toLowerCase();
    const streamResponse = ct.includes("ndjson") || ct.includes("json-stream") || ct.includes("x-ndjson");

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
      console.log(
        `${new Date().toISOString()} ${msg.method} ${msg.path} -> stream ${res.status} (${chunks} lines, ${Date.now() - started} ms)`,
      );
    } else {
      const ab = Buffer.from(await res.arrayBuffer());
      const text = JSON.stringify({
        id: msg.id,
        status: res.status,
        statusText: res.statusText,
        headers: outHeaders,
        body: ab.toString("base64"),
      });
      cache.set(msg.id, { ts: Date.now(), text });
      cleanupCache();
      await mqtt.publish(TOPIC_RES, text);
      console.log(
        `${new Date().toISOString()} ${msg.method} ${msg.path} -> ${res.status} (${ab.length} B, ${Date.now() - started} ms)`,
      );
    }
  } catch (err) {
    const text = JSON.stringify({ id: msg.id, error: String(err && err.message ? err.message : err) });
    cache.set(msg.id, { ts: Date.now(), text });
    cleanupCache();
    await mqtt.publish(TOPIC_RES, text);
    console.error(`${new Date().toISOString()} ${msg.method} ${msg.path} -> ERROR ${JSON.parse(text).error}`);
  } finally {
    inflight.delete(msg.id);
  }
}

const mqtt = new MqttClient(MQTT_URL, (topic, payload) => {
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
console.log("Moonlight Web Stream MQTT bridge");
console.log("  target:", TARGET, "| forwarded user:", FORWARDED_USER);
console.log("  topic :", TOPIC_BASE);
