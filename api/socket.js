// api/socket.js — 完整可用版
import { WebSocketServer } from "ws";

const rooms = new Map();

function genCode() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let s = "";
  for (let i = 0; i < 5; i++) s += chars[Math.floor(Math.random() * chars.length)];
  return s;
}

function broadcast(room, msg) {
  const data = JSON.stringify(msg);
  for (const p of room.players.values()) {
    if (p.ws && p.ws.readyState === 1) p.ws.send(data);
  }
}

function snapshot(room) {
  return {
    type: "state",
    code: room.code,
    state: room.state,
    winner: room.winner,
    hostToken: room.hostToken,
    players: [...room.players.entries()].map(([token, p]) => ({
      token,
      nick: p.nick,
      isHost: token === room.hostToken,
      online: !!p.ws && p.ws.readyState === 1,
    })),
  };
}

function getRoom(code) {
  let r = rooms.get(code);
  if (!r) {
    r = {
      code,
      players: new Map(), // token -> { nick, ws }
      hostToken: null,
      state: "LOBBY", // LOBBY | WAITING | ARMED | LOCKED
      winner: null,
      buzzed: new Set(),
    };
    rooms.set(code, r);
  }
  return r;
}

export default function handler(req, res) {
  if (req.method === "GET" && !req.headers.upgrade) {
    res.status(200).json({ ok: true, rooms: [...rooms.keys()] });
    return;
  }
  res.status(426).end();
}

export const config = { api: { bodyParser: false } };

// 若平台支援直接 upgrade（Vercel Fluid Compute 模式下）：
export function upgrade(server) {
  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit("connection", ws, req);
    });
  });

  wss.on("connection", (ws) => {
    let room = null;
    let token = null;

    ws.on("message", (raw) => {
      let msg;
      try { msg = JSON.parse(raw); } catch { return; }

      // 加入房間
      if (msg.type === "join") {
        const code = (msg.code || "").toUpperCase();
        token = msg.token || crypto.randomUUID();
        room = getRoom(code);

        if (room.players.size >= 10 && !room.players.has(token)) {
          ws.send(JSON.stringify({ type: "error", message: "房間已滿（最多10人）" }));
          return;
        }

        const existing = room.players.get(token);
        room.players.set(token, {
          nick: msg.nick || existing?.nick || "玩家",
          ws,
        });

        if (!room.hostToken) room.hostToken = token; // 開房者為第一任主持人
        ws.send(JSON.stringify({ type: "joined", token, code }));
        broadcast(room, snapshot(room));
        return;
      }

      if (!room || !token) return;

      switch (msg.type) {
        case "startGame": // LOBBY -> WAITING (僅主持人)
          if (token === room.hostToken && room.state === "LOBBY") {
            room.state = "WAITING";
            room.winner = null;
            room.buzzed.clear();
            broadcast(room, snapshot(room));
          }
          break;

        case "startBuzz": // WAITING -> ARMED (僅主持人)
          if (token === room.hostToken && room.state === "WAITING") {
            room.state = "ARMED";
            room.winner = null;
            room.buzzed.clear();
            broadcast(room, snapshot(room));
          }
          break;

        case "buzz": // 玩家搶答
          if (room.state !== "ARMED") return;
          if (token === room.hostToken) return; // 主持人不可搶答
          if (room.buzzed.has(token)) return;
          room.buzzed.add(token);
          room.winner = room.players.get(token)?.nick || "玩家";
          room.state = "LOCKED";
          broadcast(room, snapshot(room));
          break;

        case "reset": // LOCKED -> WAITING，清走上題人名
          if (token === room.hostToken && room.state === "LOCKED") {
            room.state = "WAITING";
            room.winner = null;
            room.buzzed.clear();
            broadcast(room, snapshot(room));
          }
          break;

        case "backToLobby": // 回到等人加入畫面，保留玩家名單
          if (token === room.hostToken) {
            room.state = "LOBBY";
            room.winner = null;
            room.buzzed.clear();
            broadcast(room, snapshot(room));
          }
          break;

        case "transferHost": // 轉讓主持人
          if (token === room.hostToken && room.players.has(msg.toToken)) {
            room.hostToken = msg.toToken;
            broadcast(room, snapshot(room));
          }
          break;

        case "kick": // 踢人
          if (token === room.hostToken && msg.toToken !== token) {
            const p = room.players.get(msg.toToken);
            if (p) {
              if (p.ws) {
                p.ws.send(JSON.stringify({ type: "kicked" }));
                p.ws.close();
              }
              room.players.delete(msg.toToken);
              if (msg.toToken === room.hostToken) room.hostToken = token;
              broadcast(room, snapshot(room));
            }
          }
          break;

        case "closeRoom":
          if (token === room.hostToken) {
            broadcast(room, { type: "closed" });
            rooms.delete(room.code);
          }
          break;
      }
    });

    ws.on("close", () => {
      if (room && token) {
        const p = room.players.get(token);
        if (p) p.ws = null; // 保留玩家身分，允許重連
        broadcast(room, snapshot(room));
      }
    });
  });
}