import http from "node:http";
import https from "node:https";
import { Transform, pipeline } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { sendJson } from "./security.mjs";

export class DeviceConnections {
  constructor() {
    this.devices = new Map();
  }
  track(deviceId, stream) {
    let streams = this.devices.get(deviceId);
    if (!streams) this.devices.set(deviceId, (streams = new Set()));
    streams.add(stream);
    stream.once("close", () => {
      streams.delete(stream);
      if (!streams.size) this.devices.delete(deviceId);
    });
  }
  revoke(deviceId) {
    for (const stream of this.devices.get(deviceId) ?? []) stream.destroy();
  }
  close() {
    for (const id of this.devices.keys()) this.revoke(id);
  }
}
function upstreamHeaders(headers, target, token, upgrade = false, origin, extraHeaders) {
  const excluded = new Set([
    "host",
    "authorization",
    "proxy-authorization",
    "origin",
    "cookie",
    "referer",
    "x-anyrun-network-token",
    "x-forwarded-for",
    "x-forwarded-host",
    "x-forwarded-proto",
    "forwarded",
    "connection",
    "keep-alive",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
    "accept-encoding",
  ]);
  for (const name of String(headers.connection ?? "").split(","))
    excluded.add(name.trim().toLowerCase());
  const result = Object.fromEntries(
    Object.entries(headers).filter(([key]) => !excluded.has(key)),
  );
  result.host = target.host;
  result["accept-encoding"] = "identity";
  // Only a caller that names one (the viewer slots' rewritten Origin) forwards an Origin upstream.
  if (typeof origin === "string" && origin) result.origin = origin;
  if (token) result.authorization = `Bearer ${token}`;
  if (upgrade) {
    result.connection = "Upgrade";
    result.upgrade = "websocket";
  }
  // Per-request headers from the caller (the self-hosted proxy's slim-avatar hint). The proxy owns
  // the transport and identity headers above; an extra header may add to the request but never
  // rewrite what the proxy set (a device must not smuggle its own Authorization or downgrade the
  // encoding contract).
  if (extraHeaders && typeof extraHeaders === "object") {
    const reserved = new Set(["host", "accept-encoding", "authorization", "proxy-authorization", "connection", "upgrade"]);
    for (const [key, value] of Object.entries(extraHeaders)) {
      if (value === undefined || value === null) continue;
      const lower = String(key).toLowerCase();
      if (reserved.has(lower)) continue;
      result[lower] = String(value);
    }
  }
  return result;
}
function responseHeaders(headers, transformed) {
  const result = {
    ...headers,
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    "cache-control": "no-store",
  };
  for (const name of [
    "connection",
    "keep-alive",
    "transfer-encoding",
    "set-cookie",
  ])
    delete result[name];
  if (transformed)
    for (const name of ["content-length", "content-encoding", "etag"])
      delete result[name];
  return result;
}
export function sseRewriter(rewrite) {
  const decoder = new StringDecoder("utf8");
  let buffered = "";
  function block(text) {
    const lines = text.split(/\r?\n/);
    const data = lines
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trimStart());
    if (!data.length) return text;
    let value;
    try {
      value = JSON.parse(data.join("\n"));
    } catch {
      return text;
    }
    let written = false;
    const rewritten = rewrite(value);
    if (rewritten === null) return "";
    return lines
      .flatMap((line) => {
        if (!line.startsWith("data:")) return [line];
        if (written) return [];
        written = true;
        return [`data: ${JSON.stringify(rewritten)}`];
      })
      .join("\n");
  }
  return new Transform({
    transform(chunk, _encoding, done) {
      try {
        buffered += decoder.write(chunk);
        if (buffered.length > 64 * 1024 * 1024)
          throw new Error("SSE frame exceeds limit");
        let boundary;
        while ((boundary = /\r?\n\r?\n/.exec(buffered))) {
          const out = block(buffered.slice(0, boundary.index));
          if (out) this.push(`${out}\n\n`);
          buffered = buffered.slice(boundary.index + boundary[0].length);
        }
        done();
      } catch (error) {
        done(error);
      }
    },
    flush(done) {
      buffered += decoder.end();
      if (buffered) {
        const out = block(buffered);
        if (out) this.push(out);
      }
      done();
    },
  });
}
export const DEFAULT_SSE_KEEPALIVE_MS = 20_000;
export const DEFAULT_UPSTREAM_HEADERS_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 0x7fff_ffff;
export function sseKeepalive(intervalMs = DEFAULT_SSE_KEEPALIVE_MS) {
  const delay = Number(intervalMs);
  const validDelay = Number.isFinite(delay) && delay > 0 && delay <= MAX_TIMEOUT_MS;
  let timer = null;
  let tail = "";
  let atBoundary = true;
  let closed = false;
  const clear = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  };
  const stream = new Transform({
    transform(chunk, _encoding, done) {
      clear();
      const text = Buffer.isBuffer(chunk)
        ? chunk.subarray(-4).toString("latin1")
        : ArrayBuffer.isView(chunk)
          ? Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength).subarray(-4).toString("latin1")
          : String(chunk).slice(-4);
      if (text.length) {
        tail = (tail + text).slice(-4);
        atBoundary = /(?:\r?\n\r?\n|\r\r)$/.test(tail);
      }
      this.push(chunk);
      arm();
      done();
    },
    flush(done) {
      closed = true;
      clear();
      done();
    },
  });
  function arm() {
    if (closed || !validDelay || !atBoundary) return;
    clear();
    timer = setTimeout(() => {
      timer = null;
      if (closed || stream.destroyed || stream.writableEnded) return;
      if (stream.readableLength >= 256 * 1024) {
        stream.destroy();
        return;
      }
      stream.push(": heartbeat\n\n");
      arm();
    }, delay);
    timer.unref?.();
  }
  stream.once("close", () => {
    closed = true;
    clear();
  });
  arm();
  return stream;
}
export function proxyHttp(
  request,
  response,
  {
    target,
    path,
    token,
    body: bufferedBody = null,
    rewrite,
    ticketCookie,
    transformHtml,
    sseKeepaliveMs = DEFAULT_SSE_KEEPALIVE_MS,
    headersTimeoutMs = DEFAULT_UPSTREAM_HEADERS_TIMEOUT_MS,
    extraHeaders,
    refused,
  },
) {
  const transport = target.protocol === "https:" ? https : http;
  const headers = upstreamHeaders(request.headers, target, token, false, undefined, extraHeaders);
  let bodyBuffer = null;
  if (bufferedBody !== null && bufferedBody !== undefined) {
    bodyBuffer = Buffer.isBuffer(bufferedBody)
      ? bufferedBody
      : Buffer.from(String(bufferedBody), "utf8");
    delete headers["transfer-encoding"];
    headers["content-length"] = String(bodyBuffer.length);
  }
  const upstream = transport.request(target, {
    path,
    method: request.method,
    headers,
  });
  response.on("close", () => upstream.destroy());
  request.on("error", () => upstream.destroy());
  // Without an upstream answer (connection refused, reset): a caller that needs its own words (the
  // viewer slots, whose websockify answers 403 to a refused request) passes `refused`.
  upstream.on("error", () =>
    sendJson(response, 502, { error: refused ?? "Host 暂不可用，请稍后重试" }),
  );
  const timer = setTimeout(
    () => upstream.destroy(new Error("Upstream headers timeout")),
    headersTimeoutMs,
  );
  upstream.once("close", () => clearTimeout(timer));
  upstream.on("response", (incoming) => {
    clearTimeout(timer);
    // A refused upgrade is an ordinary response (websockify answers 403 "Origin not allowed") and
    // carries no page; the caller's `refused` says so in words instead of replaying an empty 403.
    if (refused && incoming.statusCode >= 400) {
      incoming.resume();
      sendJson(response, 502, { error: refused });
      return;
    }
    const type = String(incoming.headers["content-type"] ?? "").toLowerCase();
    const encoding = String(incoming.headers["content-encoding"] ?? "").trim().toLowerCase();
    const identity = !encoding || encoding === "identity";
    const okStream = incoming.statusCode >= 200 && incoming.statusCode < 300 && incoming.statusCode !== 204;
    const isSse = type.includes("text/event-stream");
    const json = rewrite && type.includes("application/json");
    const sse = rewrite && isSse && okStream && identity;
    const keepaliveDelay = Number(sseKeepaliveMs);
    const keepalive =
      isSse &&
      okStream &&
      identity &&
      request.method !== "HEAD" &&
      Number.isFinite(keepaliveDelay) &&
      keepaliveDelay > 0 &&
      keepaliveDelay <= MAX_TIMEOUT_MS;
    // A small page whose markup changes on the way, such as the web client's computer view.
    const html = transformHtml && incoming.statusCode === 200 && type.includes("text/html");
    const headers = responseHeaders(incoming.headers, json || sse || keepalive || html);
    if (ticketCookie) headers["set-cookie"] = ticketCookie;
    if (isSse) headers["x-accel-buffering"] = "no";
    if (html) {
      const chunks = [];
      let size = 0;
      incoming.on("data", (chunk) => {
        size += chunk.length;
        if (size > 4 * 1024 * 1024) {
          incoming.destroy();
          sendJson(response, 502, { error: "Host 响应内容过大" });
        } else chunks.push(chunk);
      });
      incoming.on("end", () => {
        if (response.headersSent || response.destroyed) return;
        const body = Buffer.from(transformHtml(Buffer.concat(chunks).toString("utf8")));
        response.writeHead(200, { ...headers, "content-length": body.length });
        response.end(body);
      });
      incoming.on("error", () => sendJson(response, 502, { error: "Host 响应中断" }));
    } else if (json) {
      const chunks = [];
      let size = 0;
      incoming.on("data", (chunk) => {
        size += chunk.length;
        if (size > 64 * 1024 * 1024) {
          incoming.destroy();
          sendJson(response, 502, { error: "Host 响应内容过大" });
        } else chunks.push(chunk);
      });
      incoming.on("end", () => {
        try {
          const body = JSON.stringify(
            rewrite(JSON.parse(Buffer.concat(chunks).toString("utf8"))),
          );
          response.writeHead(incoming.statusCode, {
            ...headers,
            "content-length": Buffer.byteLength(body),
          });
          response.end(body);
        } catch {
          sendJson(response, 502, { error: "Host 响应格式错误" });
        }
      });
      incoming.on("error", () =>
        sendJson(response, 502, { error: "Host 响应中断" }),
      );
    } else {
      response.writeHead(incoming.statusCode, headers);
      response.flushHeaders();
      const streams = [incoming];
      if (sse) streams.push(sseRewriter(rewrite));
      if (keepalive) streams.push(sseKeepalive(keepaliveDelay));
      streams.push(response);
      pipeline(...streams, () => upstream.destroy());
    }
  });
  if (bodyBuffer !== null) {
    upstream.end(bodyBuffer);
  } else {
    request.pipe(upstream);
  }
}
export function proxyWebSocket(request, socket, head, { target, path, token, origin }) {
  const transport = target.protocol === "https:" ? https : http;
  const upstream = transport.request(target, {
    path,
    headers: upstreamHeaders(request.headers, target, token, true, origin),
  });
  const timer = setTimeout(() => upstream.destroy(), 15_000);
  socket.on("close", () => upstream.destroy());
  socket.on("error", () => upstream.destroy());
  upstream.on("error", () => socket.destroy());
  upstream.on("close", () => clearTimeout(timer));
  upstream.on("response", (response) => {
    response.resume();
    socket.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
  });
  upstream.on("upgrade", (response, remote, remoteHead) => {
    clearTimeout(timer);
    remote.on("close", () => socket.destroy());
    remote.on("error", () => socket.destroy());
    socket.on("close", () => remote.destroy());
    let status = `HTTP/1.1 ${response.statusCode} ${response.statusMessage}\r\n`;
    for (let i = 0; i < response.rawHeaders.length; i += 2)
      if (
        !["set-cookie", "server"].includes(response.rawHeaders[i].toLowerCase())
      )
        status += `${response.rawHeaders[i]}: ${response.rawHeaders[i + 1]}\r\n`;
    socket.write(`${status}\r\n`);
    if (remoteHead.length) socket.write(remoteHead);
    if (head.length) remote.write(head);
    remote.pipe(socket).pipe(remote);
  });
  upstream.end();
}
