// Call Web — Cloudflare Worker
// Serves the website and passes call messages (ring, answer, hang up…) between people.
// The actual voice/video goes straight between the two devices.
import { DurableObject } from "cloudflare:workers";

const NAME_RE = /^[a-z0-9_]{2,20}$/;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/ws") {
      if (request.headers.get("Upgrade") !== "websocket") {
        return new Response("Expected a WebSocket", { status: 426 });
      }
      return env.LOBBY.get(env.LOBBY.idFromName("lobby")).fetch(request);
    }

    if (url.pathname === "/api/ice") {
      return Response.json({ iceServers: await getIceServers(env) });
    }

    return env.ASSETS.fetch(request);
  },
};

// Connection helpers. Adds Cloudflare TURN if TURN_KEY_ID + TURN_KEY_API_TOKEN are set.
async function getIceServers(env) {
  const fallback = [{ urls: "stun:stun.cloudflare.com:3478" }];
  if (!env.TURN_KEY_ID || !env.TURN_KEY_API_TOKEN) return fallback;
  try {
    const res = await fetch(
      `https://rtc.live.cloudflare.com/v1/turn/keys/${env.TURN_KEY_ID}/credentials/generate-ice-servers`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${env.TURN_KEY_API_TOKEN}`,
          "Content-Type": "application/json",
        },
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

// One Lobby for everyone. Knows who is online and passes messages to the right person.
export class Lobby extends DurableObject {
  async fetch(request) {
    const url = new URL(request.url);
    const name = (url.searchParams.get("name") || "").toLowerCase();
    const key = url.searchParams.get("key") || "";
    if (!NAME_RE.test(name) || key.length < 16 || key.length > 64) {
      return new Response("Bad name", { status: 400 });
    }

    // A name belongs to the first device that uses it (stops others pretending to be you).
    const owner = await this.ctx.storage.get("name:" + name);
    if (owner && owner !== key) {
      return this.reject("taken");
    }
    if (!owner) await this.ctx.storage.put("name:" + name, key);

    // Same person opening the site again: close their old tab.
    for (const old of this.socketsFor(name)) {
      try { old.close(4000, "opened elsewhere"); } catch {}
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server, [name]);
    server.serializeAttachment({ name });
    server.send(JSON.stringify({ type: "hello", name }));
    return new Response(null, { status: 101, webSocket: client });
  }

  // Accept the socket just to tell the browser why, then close it.
  reject(reason) {
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    server.accept();
    server.send(JSON.stringify({ type: "error", reason }));
    server.close(4001, reason);
    return new Response(null, { status: 101, webSocket: client });
  }

  socketsFor(name) {
    return this.ctx.getWebSockets(name);
  }

  async webSocketMessage(ws, raw) {
    if (typeof raw !== "string" || raw.length > 64_000) return;
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    const from = ws.deserializeAttachment()?.name;
    const to = String(msg.to || "").toLowerCase();
    if (!from || !NAME_RE.test(to) || to === from) return;

    const targets = this.socketsFor(to);
    if (!targets.length) {
      if (msg.type === "ring") ws.send(JSON.stringify({ type: "unavailable", from: to }));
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
