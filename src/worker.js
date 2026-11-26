// Call Web — Cloudflare Worker
// Serves the website and passes call setup messages between the two people in a room.
import { DurableObject } from "cloudflare:workers";

const MAX_PEOPLE = 2;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // /ws/<room-code>  ->  the room's Durable Object
    const ws = url.pathname.match(/^\/ws\/([a-z0-9-]{3,40})$/i);
    if (ws) {
      if (request.headers.get("Upgrade") !== "websocket") {
        return new Response("Expected a WebSocket", { status: 426 });
      }
      const id = env.ROOMS.idFromName(ws[1].toLowerCase());
      return env.ROOMS.get(id).fetch(request);
    }

    // /api/ice  ->  connection servers (adds Cloudflare TURN if you set it up)
    if (url.pathname === "/api/ice") {
      return Response.json({ iceServers: await getIceServers(env) });
    }

    return env.ASSETS.fetch(request);
  },
};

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
    return data.iceServers || fallback;
  } catch {
    return fallback;
  }
}

// One Room per room code. It only relays messages; audio/video goes straight between browsers.
export class Room extends DurableObject {
  async fetch(request) {
    const people = this.ctx.getWebSockets();
    if (people.length >= MAX_PEOPLE) {
      return new Response("Room is full", { status: 403 });
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server);

    // First person in is "polite" = false, second is true (helps avoid call clashes)
    const polite = people.length > 0;
    server.send(JSON.stringify({ type: "welcome", polite, others: people.length }));
    for (const other of people) other.send(JSON.stringify({ type: "peer-joined" }));

    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, message) {
    if (typeof message !== "string" || message.length > 64_000) return;
    for (const other of this.ctx.getWebSockets()) {
      if (other !== ws) other.send(message);
    }
  }

  async webSocketClose(ws) {
    this.leave(ws);
  }

  async webSocketError(ws) {
    this.leave(ws);
  }

  leave(ws) {
    for (const other of this.ctx.getWebSockets()) {
      if (other !== ws) {
        try { other.send(JSON.stringify({ type: "peer-left" })); } catch {}
      }
    }
    try { ws.close(1000, "bye"); } catch {}
  }
}
