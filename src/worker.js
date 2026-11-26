// Call Web — Cloudflare Worker
// - Accounts: sign up, log in, log out (stored in the Lobby Durable Object)
// - 1-to-1 calls: the Lobby passes ring / answer / hang-up messages between people
// - Meetings: one Meeting Durable Object per meeting code, up to 12 people
// Voice and video go straight between devices; the server only passes messages.
import { DurableObject } from "cloudflare:workers";

const NAME_RE = /^[a-z0-9_]{3,20}$/;
const CODE_RE = /^[a-z]{3}-[a-z]{4}$/;
const MEETING_MAX = 12;
const SESSION_DAYS = 30;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    const lobby = env.LOBBY.get(env.LOBBY.idFromName("lobby"));

    if (path.startsWith("/api/") || path.startsWith("/ws")) {
      // Block other websites from using your account in the background
      const origin = request.headers.get("Origin");
      if (origin && new URL(origin).host !== url.host) {
        return new Response("Forbidden", { status: 403 });
      }
    }

    // ----- Accounts -----
    if (path === "/api/signup" || path === "/api/login") {
      if (request.method !== "POST") return new Response("Use POST", { status: 405 });
      let body;
      try { body = await request.json(); } catch { return json({ error: "Bad request" }, 400); }
      const username = String(body.username || "").trim().toLowerCase();
      const password = String(body.password || "");
      const result = path === "/api/signup"
        ? await lobby.signup(username, password)
        : await lobby.login(username, password);
      if (result.error) return json({ error: result.error }, 400);
      return json({ username: result.username }, 200, sessionCookie(result.token, SESSION_DAYS * 86400));
    }

    if (path === "/api/logout") {
      const token = getCookie(request, "sid");
      if (token) await lobby.logout(token);
      return json({ ok: true }, 200, sessionCookie("", 0));
    }

    if (path === "/api/me") {
      const user = await currentUser(request, lobby);
      return json({ username: user });
    }

    if (path === "/api/ice") {
      if (!(await currentUser(request, lobby))) return json({ error: "Log in first" }, 401);
      return json({ iceServers: await getIceServers(env) });
    }

    // ----- Live connections (must be logged in) -----
    if (path === "/ws" || path.startsWith("/ws/meet/")) {
      if (request.headers.get("Upgrade") !== "websocket") {
        return new Response("Expected a WebSocket", { status: 426 });
      }
      const user = await currentUser(request, lobby);
      if (!user) return new Response("Log in first", { status: 401 });

      const headers = new Headers(request.headers);
      headers.set("X-User", user);
      const forwarded = new Request(request, { headers });

      if (path === "/ws") return lobby.fetch(forwarded);

      const code = path.slice("/ws/meet/".length).toLowerCase();
      if (!CODE_RE.test(code)) return new Response("Bad meeting code", { status: 400 });
      return env.MEETINGS.get(env.MEETINGS.idFromName(code)).fetch(forwarded);
    }

    return env.ASSETS.fetch(request);
  },
};

// ---------- small helpers ----------
function json(data, status = 200, cookie) {
  const headers = { "Content-Type": "application/json", "Cache-Control": "no-store" };
  if (cookie) headers["Set-Cookie"] = cookie;
  return new Response(JSON.stringify(data), { status, headers });
}
function sessionCookie(token, maxAge) {
  return `sid=${token}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${maxAge}`;
}
function getCookie(request, name) {
  const all = request.headers.get("Cookie") || "";
  for (const part of all.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=");
  }
  return "";
}
async function currentUser(request, lobby) {
  const token = getCookie(request, "sid");
  if (!token || token.length > 100) return null;
  return lobby.userForToken(token);
}
function randomHex(bytes) {
  return [...crypto.getRandomValues(new Uint8Array(bytes))].map(b => b.toString(16).padStart(2, "0")).join("");
}
async function hashPassword(password, saltHex) {
  const salt = new Uint8Array(saltHex.match(/../g).map(h => parseInt(h, 16)));
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations: 100000 }, key, 256);
  return [...new Uint8Array(bits)].map(b => b.toString(16).padStart(2, "0")).join("");
}
function sameText(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// Connection helpers. Adds Cloudflare TURN if TURN_KEY_ID + TURN_KEY_API_TOKEN are set.
async function getIceServers(env) {
  const fallback = [{ urls: "stun:stun.cloudflare.com:3478" }];
  if (!env.TURN_KEY_ID || !env.TURN_KEY_API_TOKEN) return fallback;
  try {
    const res = await fetch(
      `https://rtc.live.cloudflare.com/v1/turn/keys/${env.TURN_KEY_ID}/credentials/generate-ice-servers`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${env.TURN_KEY_API_TOKEN}`, "Content-Type": "application/json" },
        body: JSON.stringify({ ttl: 86400 }),
      }
    );
    if (!res.ok) return fallback;
    const data = await res.json();
    return data.iceServers?.length ? data.iceServers : fallback;
  } catch {
    return fallback;
  }
}

// ---------- Lobby: accounts + who's online + 1-to-1 call messages ----------
export class Lobby extends DurableObject {
  async signup(username, password) {
    if (!NAME_RE.test(username)) return { error: "Username must be 3–20 letters, numbers or _" };
    if (password.length < 6) return { error: "Password must be at least 6 characters" };
    if (password.length > 200) return { error: "Password is too long" };
    if (await this.ctx.storage.get("user:" + username)) return { error: "That username is taken" };
    const salt = randomHex(16);
    const hash = await hashPassword(password, salt);
    await this.ctx.storage.put("user:" + username, { salt, hash, created: Date.now() });
    return this.newSession(username);
  }

  async login(username, password) {
    const fail = { error: "Wrong username or password" };
    if (!NAME_RE.test(username) || !password || password.length > 200) return fail;

    // Slow down people guessing passwords: 10 wrong tries = locked for 10 minutes
    const lockKey = "fails:" + username;
    const fails = (await this.ctx.storage.get(lockKey)) || { n: 0, since: Date.now() };
    if (Date.now() - fails.since > 10 * 60_000) { fails.n = 0; fails.since = Date.now(); }
    if (fails.n >= 10) return { error: "Too many tries. Wait 10 minutes." };

    const user = await this.ctx.storage.get("user:" + username);
    const ok = user && sameText(await hashPassword(password, user.salt), user.hash);
    if (!ok) {
      fails.n++;
      await this.ctx.storage.put(lockKey, fails);
      return fail;
    }
    await this.ctx.storage.delete(lockKey);
    return this.newSession(username);
  }

  async newSession(username) {
    const token = randomHex(32);
    await this.ctx.storage.put("sess:" + token, { username, exp: Date.now() + SESSION_DAYS * 86400_000 });
    return { username, token };
  }

  async logout(token) {
    const s = await this.ctx.storage.get("sess:" + token);
    await this.ctx.storage.delete("sess:" + token);
    if (s) for (const ws of this.ctx.getWebSockets(s.username)) {
      try { ws.close(4003, "logged out"); } catch {}
    }
  }

  async userForToken(token) {
    const s = await this.ctx.storage.get("sess:" + token);
    if (!s) return null;
    if (s.exp < Date.now()) { await this.ctx.storage.delete("sess:" + token); return null; }
    return s.username;
  }

  // WebSocket for being online and getting calls
  async fetch(request) {
    const name = request.headers.get("X-User");
    if (!name) return new Response("Log in first", { status: 401 });

    // Same person opening the site again: close their old tab.
    for (const old of this.ctx.getWebSockets(name)) {
      try { old.close(4000, "opened elsewhere"); } catch {}
    }
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server, [name]);
    server.serializeAttachment({ name });
    server.send(JSON.stringify({ type: "hello", name }));
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, raw) {
    if (typeof raw !== "string" || raw.length > 64_000) return;
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    const from = ws.deserializeAttachment()?.name;

    // Which of these people are online right now? (for the friends list)
    if (msg.type === "presence" && Array.isArray(msg.names)) {
      const online = msg.names.slice(0, 50).map(n => String(n).toLowerCase())
        .filter(n => NAME_RE.test(n) && this.ctx.getWebSockets(n).length > 0);
      ws.send(JSON.stringify({ type: "presence", online }));
      return;
    }

    const to = String(msg.to || "").toLowerCase();
    if (!from || !NAME_RE.test(to) || to === from) return;

    const targets = this.ctx.getWebSockets(to);
    if (!targets.length) {
      if (msg.type === "ring") {
        const exists = await this.ctx.storage.get("user:" + to);
        ws.send(JSON.stringify({ type: exists ? "unavailable" : "nouser", from: to }));
      }
      return;
    }
    msg.from = from;
    delete msg.to;
    const out = JSON.stringify(msg);
    for (const t of targets) t.send(out);
  }

  async webSocketClose() {}
  async webSocketError() {}
}

// ---------- Meeting: up to 12 people ----------
export class Meeting extends DurableObject {
  async fetch(request) {
    const name = request.headers.get("X-User");
    if (!name) return new Response("Log in first", { status: 401 });

    const people = this.ctx.getWebSockets();
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    if (people.length >= MEETING_MAX) {
      server.accept();
      server.send(JSON.stringify({ type: "full" }));
      server.close(4004, "full");
      return new Response(null, { status: 101, webSocket: client });
    }

    const id = randomHex(6);
    this.ctx.acceptWebSocket(server, [id]);
    server.serializeAttachment({ id, name });

    const others = people.map(ws => ws.deserializeAttachment()).filter(Boolean);
    server.send(JSON.stringify({ type: "welcome", you: id, peers: others, max: MEETING_MAX }));
    const hello = JSON.stringify({ type: "joined", id, name });
    for (const ws of people) ws.send(hello);

    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, raw) {
    if (typeof raw !== "string" || raw.length > 64_000) return;
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    const me = ws.deserializeAttachment();
    if (!me) return;
    msg.from = me.id;

    if (msg.type === "chat") {
      // future use: messages to everyone
      return;
    }
    const target = this.ctx.getWebSockets(String(msg.to || ""))[0];
    if (!target) return;
    delete msg.to;
    target.send(JSON.stringify(msg));
  }

  async webSocketClose(ws) { this.leave(ws); }
  async webSocketError(ws) { this.leave(ws); }

  leave(ws) {
    const me = ws.deserializeAttachment();
    if (!me) return;
    const bye = JSON.stringify({ type: "left", id: me.id });
    for (const other of this.ctx.getWebSockets()) {
      if (other !== ws) { try { other.send(bye); } catch {} }
    }
    try { ws.close(1000, "bye"); } catch {}
  }
}
