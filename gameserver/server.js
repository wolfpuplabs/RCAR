// Authoritative game server for RC Arena.
// Clients send their car transform (in shared coords) + speed.
// The SERVER is the single source of truth for: collisions -> damage,
// score, death/respawn. It broadcasts a snapshot ~20x/sec.
const http = require('http');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 8080;
const TICK_MS = 50;                 // 20 Hz
const CAR_R = 0.06;                 // must match client
const HIT_DIST = CAR_R * 2;
const HIT_COOLDOWN = 450;           // ms between damage events per pair
const RESPAWN_MS = 1500;
const STALE_MS = 5000;              // drop players we haven't heard from

const rooms = new Map();            // roomName -> { players: Map<id,player> }

function getRoom(name) {
  if (!rooms.has(name)) rooms.set(name, { players: new Map(), hits: new Map() });
  return rooms.get(name);
}

const server = http.createServer((_req, res) => { res.writeHead(200); res.end('RC Arena game server OK'); });
const wss = new WebSocketServer({ server });

let nextId = 1;

wss.on('connection', (ws) => {
  ws.id = String(nextId++);
  ws.room = null;

  ws.on('message', (buf) => {
    let m; try { m = JSON.parse(buf); } catch { return; }

    if (m.t === 'join') {
      ws.room = ('' + (m.room || 'default')).slice(0, 40);
      const room = getRoom(ws.room);
      room.players.set(ws.id, {
        id: ws.id, ws, n: ('' + (m.name || 'Player')).slice(0, 14),
        x: 0, z: 0, h: 0, speed: 0, hp: 100, score: 0,
        alive: true, respawnAt: 0, last: Date.now(),
      });
      ws.send(JSON.stringify({ t: 'welcome', id: ws.id }));
    }
    else if (m.t === 'state' && ws.room) {
      const p = getRoom(ws.room).players.get(ws.id);
      if (p) { p.x = m.x; p.z = m.z; p.h = m.h; p.speed = m.speed || 0; p.last = Date.now(); }
    }
  });

  ws.on('close', () => {
    if (ws.room && rooms.has(ws.room)) {
      getRoom(ws.room).players.delete(ws.id);
    }
  });
});

// --- authoritative tick ---
setInterval(() => {
  const now = Date.now();
  for (const [name, room] of rooms) {
    const players = [...room.players.values()];

    // drop stale / respawn dead
    for (const p of players) {
      if (now - p.last > STALE_MS) { room.players.delete(p.id); continue; }
      if (!p.alive && now >= p.respawnAt) { p.alive = true; p.hp = 100; p.x = 0; p.z = 0; }
    }

    // pairwise collisions (only between alive players)
    const alive = players.filter(p => p.alive && room.players.has(p.id));
    for (let i = 0; i < alive.length; i++) {
      for (let j = i + 1; j < alive.length; j++) {
        const a = alive[i], b = alive[j];
        const dx = a.x - b.x, dz = a.z - b.z, d = Math.hypot(dx, dz);
        if (d < HIT_DIST) {
          const key = a.id < b.id ? a.id + '|' + b.id : b.id + '|' + a.id;
          if (now - (room.hits.get(key) || 0) > HIT_COOLDOWN) {
            room.hits.set(key, now);
            const closing = Math.abs(a.speed) + Math.abs(b.speed);
            const dmg = 5 + closing * 30;
            a.hp = Math.max(0, a.hp - dmg);
            b.hp = Math.max(0, b.hp - dmg);
            // score goes to the faster one (the rammer)
            if (Math.abs(a.speed) >= Math.abs(b.speed)) a.score += 1; else b.score += 1;
            killCheck(a, now); killCheck(b, now);
          }
        }
      }
    }

    // regen for those not recently hit is handled implicitly by clients' display;
    // here we keep hp as-is (authoritative). Optional slow regen:
    for (const p of alive) if (p.hp < 100) p.hp = Math.min(100, p.hp + 0.4);

    // broadcast snapshot
    const snap = JSON.stringify({
      t: 'snap',
      players: players.filter(p => room.players.has(p.id)).map(p => ({
        id: p.id, n: p.n, x: p.x, z: p.z, h: p.h, hp: Math.round(p.hp),
        score: p.score, alive: p.alive,
      })),
    });
    for (const p of room.players.values()) {
      if (p.ws.readyState === 1) p.ws.send(snap);
    }

    if (room.players.size === 0) rooms.delete(name);
  }
}, TICK_MS);

function killCheck(p, now) {
  if (p.hp <= 0 && p.alive) { p.alive = false; p.respawnAt = now + RESPAWN_MS; }
}

server.listen(PORT, () => console.log(`RC Arena game server on :${PORT} (ws)`));
