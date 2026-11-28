// FaceChat — Cloudflare Worker
// - Accounts: sign up, log in, log out (stored in the Lobby Durable Object)
// - 1-to-1 calls: the Lobby passes ring / answer / hang-up messages between people
// - Meetings: one Meeting Durable Object per meeting code, up to 12 people
// Voice and video go straight between devices; the server only passes messages.
import { DurableObject } from "cloudflare:workers";

const NAME_RE = /^[a-z0-9_]{3,20}$/;
const CODE_RE = /^[a-z]{3}-[a-z]{4}$/;
const MEETING_MAX = 12;
const GROUP_MAX = 30;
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

    // ----- Account settings -----
    if (path === "/api/password" || path === "/api/logout-all" || path === "/api/delete-account") {
      if (request.method !== "POST") return new Response("Use POST", { status: 405 });
      const user = await currentUser(request, lobby);
      if (!user) return json({ error: "Log in first" }, 401);
      const token = getCookie(request, "sid");
      let body = {};
      try { body = await request.json(); } catch {}
      if (path === "/api/password") {
        const r = await lobby.changePassword(user, String(body.current || ""), String(body.next || ""));
        return r.error ? json(r, 400) : json({ ok: true });
      }
      if (path === "/api/logout-all") {
        await lobby.logoutAll(user, token);
        return json({ ok: true }, 200, sessionCookie("", 0));
      }
      const r = await lobby.deleteAccount(user, String(body.password || ""), token);
      return r.error ? json(r, 400) : json({ ok: true }, 200, sessionCookie("", 0));
    }

    if (path === "/api/me") {
      const user = await currentUser(request, lobby);
      return json({ username: user });
    }

    if (path === "/api/profile" && request.method === "POST") {
      const user = await currentUser(request, lobby);
      if (!user) return json({ error: "Log in first" }, 401);
      let body;
      try { body = await request.json(); } catch { return json({ error: "Bad request" }, 400); }
      const result = await lobby.setProfile(user, body);
      return result.error ? json(result, 400) : json(result);
    }

    if (path === "/api/profiles") {
      if (!(await currentUser(request, lobby))) return json({ error: "Log in first" }, 401);
      const names = (url.searchParams.get("names") || "").toLowerCase().split(",").filter(n => NAME_RE.test(n)).slice(0, 60);
      return json(await lobby.getProfiles(names));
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
    const list = (await this.ctx.storage.get("sessions:" + username)) || [];
    list.push(token);
    while (list.length > 20) await this.ctx.storage.delete("sess:" + list.shift());
    await this.ctx.storage.put("sessions:" + username, list);
    return { username, token };
  }

  async logout(token) {
    const s = await this.ctx.storage.get("sess:" + token);
    await this.ctx.storage.delete("sess:" + token);
    if (s) {
      const list = ((await this.ctx.storage.get("sessions:" + s.username)) || []).filter(t => t !== token);
      await this.ctx.storage.put("sessions:" + s.username, list);
    }
  }

  async checkPassword(username, password) {
    const user = await this.ctx.storage.get("user:" + username);
    return !!user && password.length <= 200 && sameText(await hashPassword(password, user.salt), user.hash);
  }

  async changePassword(username, current, next) {
    if (next.length < 6) return { error: "New password must be at least 6 characters" };
    if (next.length > 200) return { error: "New password is too long" };
    if (!(await this.checkPassword(username, current))) return { error: "Your current password is wrong" };
    const user = await this.ctx.storage.get("user:" + username);
    user.salt = randomHex(16);
    user.hash = await hashPassword(next, user.salt);
    await this.ctx.storage.put("user:" + username, user);
    return { ok: true };
  }

  // Sign out on every device
  async logoutAll(username, currentToken) {
    const list = (await this.ctx.storage.get("sessions:" + username)) || [];
    if (currentToken) list.push(currentToken);
    for (const t of list) await this.ctx.storage.delete("sess:" + t);
    await this.ctx.storage.delete("sessions:" + username);
    for (const ws of this.ctx.getWebSockets(username)) {
      try { ws.close(4003, "logged out"); } catch {}
    }
  }

  async deleteAccount(username, password, currentToken) {
    if (!(await this.checkPassword(username, password))) return { error: "Wrong password" };
    await this.logoutAll(username, currentToken);
    for (const gid of (await this.ctx.storage.get("groups:" + username)) || []) {
      const g = await this.ctx.storage.get("group:" + gid);
      if (!g) continue;
      g.members = g.members.filter(m => m !== username);
      if (!g.members.length) { await this.ctx.storage.delete("group:" + gid); await this.ctx.storage.delete("gmsgs:" + gid); continue; }
      if (g.owner === username) g.owner = g.members[0];
      await this.ctx.storage.put("group:" + gid, g);
      this.sendTo(g.members, { type: "group", group: g });
    }
    await this.ctx.storage.delete("groups:" + username);
    for (const k of ["user:", "profile:", "convos:", "unread:", "settings:", "fails:"]) {
      await this.ctx.storage.delete(k + username);
    }
    return { ok: true };
  }

  async userForToken(token) {
    const s = await this.ctx.storage.get("sess:" + token);
    if (!s) return null;
    if (s.exp < Date.now()) { await this.ctx.storage.delete("sess:" + token); return null; }
    return s.username;
  }

  // ----- Profiles (colour, emoji, photo) -----
  async setProfile(name, p) {
    const color = String(p.color || "");
    const emoji = String(p.emoji || "");
    const photo = String(p.photo || "");
    if (color && !/^#[0-9a-f]{6}$/i.test(color)) return { error: "Bad colour" };
    if (emoji.length > 16) return { error: "Bad emoji" };
    if (photo && (!photo.startsWith("data:image/jpeg;base64,") || photo.length > 150_000)) {
      return { error: "That photo is too big" };
    }
    const profile = { color, emoji, photo };
    await this.ctx.storage.put("profile:" + name, profile);
    return profile;
  }

  async getProfiles(names) {
    if (!names.length) return {};
    const found = await this.ctx.storage.get(names.map(n => "profile:" + n));
    const out = {};
    for (const [key, value] of found) out[key.slice(8)] = value;
    return out;
  }

  // WebSocket for being online and getting calls
  async fetch(request) {
    const name = request.headers.get("X-User");
    if (!name) return new Response("Log in first", { status: 401 });

    // You can be logged in on several devices at once (iPad + PC): all of them ring.
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    const prefs = (await this.ctx.storage.get("settings:" + name)) || {};
    this.ctx.acceptWebSocket(server, [name]);
    server.serializeAttachment({ name, invisible: !!prefs.invisible });
    const unread = (await this.ctx.storage.get("unread:" + name)) || {};
    const convos = (await this.ctx.storage.get("convos:" + name)) || {};
    const groups = await this.groupsFor(name);
    server.send(JSON.stringify({ type: "hello", name, unread, convos, groups, invisible: !!prefs.invisible }));
    return new Response(null, { status: 101, webSocket: client });
  }

  // ----- Group chat helpers -----
  async groupsFor(name) {
    const ids = (await this.ctx.storage.get("groups:" + name)) || [];
    const out = {};
    for (const id of ids) { const g = await this.ctx.storage.get("group:" + id); if (g) out[id] = g; }
    return out;
  }
  sendTo(names, obj) {
    const out = JSON.stringify(obj);
    for (const n of names) for (const w of this.ctx.getWebSockets(n)) { try { w.send(out); } catch {} }
  }
  async touchConvo(user, key, entry, bumpUnread) {
    const store = this.ctx.storage;
    const c = (await store.get("convos:" + user)) || {};
    c[key] = entry;
    await store.put("convos:" + user, c);
    if (bumpUnread) {
      const u = (await store.get("unread:" + user)) || {};
      u[key] = (u[key] || 0) + 1;
      await store.put("unread:" + user, u);
    }
  }
  async dropConvo(user, key) {
    const store = this.ctx.storage;
    const c = (await store.get("convos:" + user)) || {}; delete c[key]; await store.put("convos:" + user, c);
    const u = (await store.get("unread:" + user)) || {}; delete u[key]; await store.put("unread:" + user, u);
  }
  // Post a message (or a "jack added sam" note) to a group and tell every member
  async postToGroup(g, from, text, extra = {}) {
    const store = this.ctx.storage;
    const at = Date.now();
    const m = { from, text, at, ...extra };
    const msgs = (await store.get("gmsgs:" + g.id)) || [];
    msgs.push(m);
    if (msgs.length > 300) msgs.splice(0, msgs.length - 300);
    await store.put("gmsgs:" + g.id, msgs);
    for (const member of g.members) {
      await this.touchConvo(member, "g:" + g.id, { last: text.slice(0, 80), at, from, group: true }, !m.sys && member !== from);
    }
    this.sendTo(g.members, { type: "gmsg", gid: g.id, ...m });
  }
  async validMembers(names, me) {
    const out = [];
    for (const raw of Array.isArray(names) ? names.slice(0, 40) : []) {
      const n = String(raw).toLowerCase();
      if (NAME_RE.test(n) && n !== me && !out.includes(n) && (await this.ctx.storage.get("user:" + n))) out.push(n);
    }
    return out;
  }

  async onGroupMessage(ws, from, msg) {
    const store = this.ctx.storage;
    const err = (text) => ws.send(JSON.stringify({ type: "gerror", text }));

    if (msg.type === "gcreate") {
      const name = String(msg.name || "").trim().slice(0, 40);
      if (!name) return err("Give your group a name");
      const members = await this.validMembers(msg.members, from);
      if (!members.length) return err("Add at least one person who has a FaceChat account");
      const missing = (Array.isArray(msg.members) ? msg.members : []).map(n => String(n).toLowerCase()).filter(n => n !== from && !members.includes(n));
      const g = { id: randomHex(6), name, owner: from, members: [from, ...members].slice(0, GROUP_MAX), created: Date.now() };
      await store.put("group:" + g.id, g);
      for (const m of g.members) {
        const ids = (await store.get("groups:" + m)) || []; ids.push(g.id); await store.put("groups:" + m, ids);
      }
      this.sendTo(g.members, { type: "group", group: g, by: from });
      await this.postToGroup(g, from, `${from} created the group "${name}"`, { sys: true });
      ws.send(JSON.stringify({ type: "gcreated", gid: g.id }));
      if (missing.length) err(`Couldn't find: ${missing.slice(0, 5).join(", ")} (no FaceChat account)`);
      return;
    }

    const gid = String(msg.gid || "");
    const g = /^[0-9a-f]{12}$/.test(gid) ? await store.get("group:" + gid) : null;
    if (!g || !g.members.includes(from)) return err("You're not in that group");

    if (msg.type === "gmsg") {
      const text = String(msg.text || "").trim().slice(0, 1000);
      const extra = {};
      if (msg.meet && CODE_RE.test(String(msg.meet))) extra.meet = String(msg.meet);
      if (!text) return;
      await this.postToGroup(g, from, text, extra);
      return;
    }
    if (msg.type === "ghistory") {
      ws.send(JSON.stringify({ type: "ghistory", gid, group: g, msgs: (await store.get("gmsgs:" + gid)) || [] }));
      return;
    }
    if (msg.type === "gread") {
      const u = (await store.get("unread:" + from)) || {};
      if (u["g:" + gid]) { delete u["g:" + gid]; await store.put("unread:" + from, u); }
      return;
    }
    if (msg.type === "grename") {
      const name = String(msg.name || "").trim().slice(0, 40);
      if (!name || name === g.name) return;
      g.name = name; await store.put("group:" + gid, g);
      this.sendTo(g.members, { type: "group", group: g });
      await this.postToGroup(g, from, `${from} renamed the group to "${name}"`, { sys: true });
      return;
    }
    if (msg.type === "gadd") {
      const valid = await this.validMembers(msg.names, from);
      const add = valid.filter(n => !g.members.includes(n));
      const missing = (Array.isArray(msg.names) ? msg.names : []).map(n => String(n).toLowerCase()).filter(n => !valid.includes(n) && n !== from);
      if (missing.length) err(`Couldn't find: ${missing.slice(0, 5).join(", ")} (no FaceChat account)`);
      if (!add.length) return missing.length ? undefined : err("They're already in the group");
      if (g.members.length + add.length > GROUP_MAX) return err(`Groups can have up to ${GROUP_MAX} people`);
      g.members.push(...add); await store.put("group:" + gid, g);
      for (const m of add) { const ids = (await store.get("groups:" + m)) || []; ids.push(gid); await store.put("groups:" + m, ids); }
      this.sendTo(g.members, { type: "group", group: g, by: from });
      await this.postToGroup(g, from, `${from} added ${add.join(", ")}`, { sys: true });
      return;
    }
    if (msg.type === "gleave") {
      g.members = g.members.filter(m => m !== from);
      const ids = ((await store.get("groups:" + from)) || []).filter(i => i !== gid);
      await store.put("groups:" + from, ids);
      await this.dropConvo(from, "g:" + gid);
      this.sendTo([from], { type: "gremoved", gid });
      if (!g.members.length) {
        await store.delete("group:" + gid); await store.delete("gmsgs:" + gid);
        return;
      }
      if (g.owner === from) g.owner = g.members[0];
      await store.put("group:" + gid, g);
      this.sendTo(g.members, { type: "group", group: g });
      await this.postToGroup(g, from, `${from} left the group`, { sys: true });
    }
  }

  async webSocketMessage(ws, raw) {
    if (typeof raw !== "string" || raw.length > 64_000) return;
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    const from = ws.deserializeAttachment()?.name;
    if (from && typeof msg.type === "string" && msg.type[0] === "g" && ["gcreate", "gmsg", "ghistory", "gread", "grename", "gadd", "gleave"].includes(msg.type)) {
      return this.onGroupMessage(ws, from, msg);
    }

    // Which of these people are online right now? (for the friends list)
    if (msg.type === "presence" && Array.isArray(msg.names)) {
      const online = msg.names.slice(0, 50).map(n => String(n).toLowerCase())
        .filter(n => NAME_RE.test(n) && this.ctx.getWebSockets(n).some(w => !w.deserializeAttachment()?.invisible));
      ws.send(JSON.stringify({ type: "presence", online }));
      return;
    }

    // "Appear offline" setting
    if (msg.type === "invisible") {
      const on = !!msg.on;
      for (const w of this.ctx.getWebSockets(from)) w.serializeAttachment({ name: from, invisible: on });
      const prefs = (await this.ctx.storage.get("settings:" + from)) || {};
      prefs.invisible = on;
      await this.ctx.storage.put("settings:" + from, prefs);
      return;
    }

    const to = String(msg.to || msg.with || "").toLowerCase();
    if (!from || !NAME_RE.test(to) || to === from) return;
    const store = this.ctx.storage;
    const dmKey = "dm:" + [from, to].sort().join("|");

    // ----- Private messages (saved, so friends get them later) -----
    if (msg.type === "dm") {
      const text = String(msg.text || "").trim().slice(0, 1000);
      if (!text) return;
      if (!(await store.get("user:" + to))) {
        ws.send(JSON.stringify({ type: "dmerror", to, reason: "nouser" }));
        return;
      }
      const at = Date.now();
      const msgs = (await store.get(dmKey)) || [];
      msgs.push({ from, text, at });
      if (msgs.length > 200) msgs.splice(0, msgs.length - 200);
      await store.put(dmKey, msgs);
      for (const [a, b] of [[from, to], [to, from]]) {
        const c = (await store.get("convos:" + a)) || {};
        c[b] = { last: text.slice(0, 80), at, from };
        await store.put("convos:" + a, c);
      }
      const unread = (await store.get("unread:" + to)) || {};
      unread[from] = (unread[from] || 0) + 1;
      await store.put("unread:" + to, unread);
      const out = JSON.stringify({ type: "dm", from, text, at });
      for (const t of this.ctx.getWebSockets(to)) t.send(out);
      const sent = JSON.stringify({ type: "dmsent", to, text, at });
      for (const w of this.ctx.getWebSockets(from)) w.send(sent);   // shows on all my devices
      return;
    }
    if (msg.type === "dmhistory") {
      if (!(await store.get("user:" + to))) {
        ws.send(JSON.stringify({ type: "dmerror", to, reason: "nouser" }));
        return;
      }
      ws.send(JSON.stringify({ type: "dmhistory", with: to, msgs: (await store.get(dmKey)) || [] }));
      return;
    }
    if (msg.type === "dmread") {
      const unread = (await store.get("unread:" + from)) || {};
      if (unread[to]) { delete unread[to]; await store.put("unread:" + from, unread); }
      return;
    }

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

    // Answered or declined on one device: stop my other devices ringing
    if (["accept", "hangup", "busy", "dnd"].includes(msg.type)) {
      const handled = JSON.stringify({ type: "handled", id: msg.id, from: to });
      for (const w of this.ctx.getWebSockets(from)) if (w !== ws) w.send(handled);
    }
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

    // Messages for everyone in the meeting
    if (!msg.to) {
      if (!["chat", "react", "hand", "screen", "cam"].includes(msg.type)) return;
      msg.name = me.name;
      if (msg.type === "chat") {
        msg.text = String(msg.text || "").trim().slice(0, 500);
        if (!msg.text) return;
      }
      if (msg.type === "react") msg.emoji = String(msg.emoji || "").slice(0, 8);
      const out = JSON.stringify(msg);
      for (const other of this.ctx.getWebSockets()) if (other !== ws) other.send(out);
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
