// 零依赖服务器：静态文件 + 原生 WebSocket（RFC 6455）
// 运行：node server.js     默认 http://localhost:3000

import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Room, PRESETS } from './game/room.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(ROOT, 'public');
const DEFAULT_PORT = Number(process.env.PORT || 3000);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

// ---------------------------------------------------------------- 静态文件

function serveStatic(req, res) {
  let p = decodeURIComponent((req.url || '/').split('?')[0]);
  if (p === '/') p = '/index.html';
  if (p === '/favicon.ico') { res.writeHead(204); return res.end(); }
  const file = path.normalize(path.join(PUBLIC_DIR, p));
  if (!file.startsWith(PUBLIC_DIR)) { res.writeHead(403); return res.end('forbidden'); }
  fs.readFile(file, (err, data) => {
    if (err) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      return res.end('404 Not Found');
    }
    res.writeHead(200, {
      'content-type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'cache-control': 'no-cache',
    });
    res.end(data);
  });
}

// ---------------------------------------------------------------- 极简 WebSocket

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

class Conn {
  constructor(socket) {
    this.socket = socket;
    this.buf = Buffer.alloc(0);
    this.open = true;
    this.room = null;
    this.playerId = null;
    this.isHost = false;
    socket.setNoDelay(true);
    socket.on('data', (d) => this.feed(d));
    socket.on('close', () => this.destroy());
    socket.on('error', () => this.destroy());
  }

  feed(chunk) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    while (this.open) {
      if (this.buf.length < 2) return;
      const b0 = this.buf[0];
      const b1 = this.buf[1];
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let off = 2;
      if (len === 126) {
        if (this.buf.length < 4) return;
        len = this.buf.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (this.buf.length < 10) return;
        len = Number(this.buf.readBigUInt64BE(2));
        off = 10;
      }
      let mask = null;
      if (masked) {
        if (this.buf.length < off + 4) return;
        mask = this.buf.subarray(off, off + 4);
        off += 4;
      }
      if (this.buf.length < off + len) return;
      const payload = Buffer.from(this.buf.subarray(off, off + len));
      this.buf = this.buf.subarray(off + len);
      if (mask) for (let i = 0; i < len; i++) payload[i] ^= mask[i & 3];

      if (opcode === 0x8) { this.close(); return; }
      if (opcode === 0x9) { this.writeFrame(0x8a, Buffer.alloc(0)); continue; }
      if (opcode === 0xa) continue;
      if (opcode === 0x1 || opcode === 0x0) this.onMessage(payload.toString('utf8'));
    }
  }

  writeFrame(opcode, data) {
    if (!this.open || !this.socket.writable) return false;
    let header;
    if (data.length < 126) {
      header = Buffer.from([0x80 | opcode, data.length]);
    } else if (data.length < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode;
      header[1] = 126;
      header.writeUInt16BE(data.length, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode;
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(data.length), 2);
    }
    try {
      this.socket.write(Buffer.concat([header, data]));
      return true;
    } catch {
      this.destroy();
      return false;
    }
  }

  send(obj) { this.writeFrame(0x1, Buffer.from(JSON.stringify(obj))); }

  close() {
    this.writeFrame(0x8, Buffer.alloc(0));
    this.destroy();
  }

  destroy() {
    if (!this.open) return;
    this.open = false;
    try { this.socket.destroy(); } catch { /* ignore */ }
    if (this.onClose) this.onClose();
  }
}

// ---------------------------------------------------------------- 房间

const rooms = new Map();

function makeCode() {
  for (let i = 0; i < 500; i++) {
    const code = String(1000 + Math.floor(Math.random() * 9000));
    if (!rooms.has(code)) return code;
  }
  return String(1000 + Math.floor(Math.random() * 9000));
}

function createRoom() {
  const room = new Room(makeCode());
  room.conns = new Map();
  room.hostConn = null;
  room.setCards(PRESETS[1].cards);
  room.log.length = 0;
  rooms.set(room.code, room);
  return room;
}

function broadcast(room) {
  if (!room) return;
  if (room.hostConn && room.hostConn.open) {
    room.hostConn.send({ t: 'state', view: room.hostView() });
  }
  for (const [pid, conn] of room.conns) {
    if (!conn.open) continue;
    const p = room.players.get(pid);
    if (!p) continue;
    conn.send({ t: 'state', view: room.playerView(p) });
  }
}

function attach(conn, room, { playerId = null, isHost = false } = {}) {
  conn.room = room;
  conn.playerId = playerId;
  conn.isHost = isHost;
  if (isHost) room.hostConn = conn;
  else if (playerId) room.conns.set(playerId, conn);
}

function detach(conn) {
  const room = conn.room;
  if (!room) return;
  if (conn.isHost && room.hostConn === conn) room.hostConn = null;
  if (conn.playerId) {
    if (room.conns.get(conn.playerId) === conn) room.conns.delete(conn.playerId);
    const p = room.players.get(conn.playerId);
    if (p) { p.connected = false; p.disconnectedAt = Date.now(); }
  }
  conn.room = null;
  broadcast(room);
}

function fail(conn, msg) { conn.send({ t: 'error', msg }); }

function handleMessage(conn, raw) {
  let m;
  try { m = JSON.parse(raw); } catch { return; }
  if (!m || typeof m.t !== 'string') return;

  const roomScoped = !['create', 'peek', 'join', 'resume'].includes(m.t);
  if (roomScoped && !conn.room) return;

  switch (m.t) {
    case 'create': {
      const room = createRoom();
      room.hostName = String(m.name || '主持人').trim().slice(0, 8) || '主持人';
      attach(conn, room, { isHost: true });
      conn.send({ t: 'auth', code: room.code, token: room.hostToken, isHost: true });
      broadcast(room);
      return;
    }

    case 'peek': {
      const room = rooms.get(String(m.code || '').trim());
      if (!room) return fail(conn, '房间不存在，检查一下号码');
      conn.send({
        t: 'peeked',
        code: room.code,
        capacity: room.capacity,
        phase: room.phase,
        taken: room.seats.map((pid, i) => (pid ? i + 1 : 0)).filter(Boolean),
      });
      return;
    }

    case 'join': {
      const room = rooms.get(String(m.code || '').trim());
      if (!room) return fail(conn, '房间不存在，检查一下号码');
      if (room.phase !== 'lobby') return fail(conn, '这一局已经开始了，等下一局吧');
      const p = room.join(m.name, m.seat, m.token);
      if (p.error) return fail(conn, p.error);
      attach(conn, room, { playerId: p.id });
      conn.send({ t: 'auth', code: room.code, token: p.token, isHost: false });
      broadcast(room);
      return;
    }

    case 'resume': {
      const room = rooms.get(String(m.code || '').trim());
      if (!room) return conn.send({ t: 'kicked', msg: '房间已经不存在了' });
      if (m.token && m.token === room.hostToken) {
        attach(conn, room, { isHost: true });
        conn.send({ t: 'auth', code: room.code, token: room.hostToken, isHost: true });
        broadcast(room);
        return;
      }
      const p = room.join(null, -1, m.token);
      if (p && p.error) return conn.send({ t: 'kicked', msg: '这个房间里没有你的位置了' });
      attach(conn, room, { playerId: p.id });
      conn.send({ t: 'auth', code: room.code, token: p.token, isHost: false });
      broadcast(room);
      return;
    }

    case 'setCards': {
      if (!conn.isHost) return fail(conn, '只有主持人能操作');
      const r = conn.room.setCards(m.cards);
      if (r.error) return fail(conn, r.error);
      broadcast(conn.room);
      return;
    }

    case 'startDraw': {
      if (!conn.isHost) return fail(conn, '只有主持人能操作');
      const r = conn.room.startDraw();
      if (r.error) return fail(conn, r.error);
      broadcast(conn.room);
      return;
    }

    case 'draw': {
      const r = conn.room.draw(conn.playerId);
      if (r.error) return fail(conn, r.error);
      broadcast(conn.room);
      return;
    }

    case 'forceDraw': {
      if (!conn.isHost) return fail(conn, '只有主持人能操作');
      const r = conn.room.forceDraw();
      if (r.error) return fail(conn, r.error);
      broadcast(conn.room);
      return;
    }

    case 'startVote': {
      if (!conn.isHost) return fail(conn, '只有主持人能操作');
      const r = conn.room.startVote();
      if (r.error) return fail(conn, r.error);
      broadcast(conn.room);
      return;
    }

    case 'vote': {
      const r = conn.room.vote(conn.playerId, m.seat);
      if (r.error) return fail(conn, r.error);
      broadcast(conn.room);
      return;
    }

    case 'endVote': {
      if (!conn.isHost) return fail(conn, '只有主持人能操作');
      const r = conn.room.endVote();
      if (r.error) return fail(conn, r.error);
      broadcast(conn.room);
      return;
    }

    case 'closeResult': {
      if (!conn.isHost) return fail(conn, '只有主持人能操作');
      const r = conn.room.closeResult();
      if (r.error) return fail(conn, r.error);
      broadcast(conn.room);
      return;
    }

    case 'setOut': {
      if (!conn.isHost) return fail(conn, '只有主持人能操作');
      const r = conn.room.setOut(m.seat, m.out);
      if (r.error) return fail(conn, r.error);
      broadcast(conn.room);
      return;
    }

    case 'kick': {
      if (!conn.isHost) return fail(conn, '只有主持人能操作');
      const room = conn.room;
      if (room.phase !== 'lobby') return fail(conn, '发牌后不能把人移出房间');
      const p = room.playerAt(Number(m.seat));
      if (!p) return fail(conn, '这个序号没有人');
      const pc = room.conns.get(p.id);
      if (pc) {
        room.conns.delete(p.id);
        pc.send({ t: 'kicked', msg: '主持人把你移出了房间' });
        pc.room = null;
        pc.playerId = null;
      }
      room.removePlayer(p.id);
      broadcast(room);
      return;
    }

    case 'endGame': {
      if (!conn.isHost) return fail(conn, '只有主持人能操作');
      const r = conn.room.endGame();
      if (r.error) return fail(conn, r.error);
      broadcast(conn.room);
      return;
    }

    case 'reset': {
      if (!conn.isHost) return fail(conn, '只有主持人能操作');
      const r = conn.room.reset();
      if (r.error) return fail(conn, r.error);
      broadcast(conn.room);
      return;
    }

    case 'leave': {
      const room = conn.room;
      if (!room) return;
      if (conn.isHost) {
        // 主持人离开 = 解散房间：通知所有人并销毁
        for (const pc of room.conns.values()) {
          try {
            if (pc.open) pc.send({ t: 'closed', msg: '主持人已解散房间' });
          } catch { /* ignore */ }
          pc.room = null;
          pc.playerId = null;
          pc.isHost = false;
        }
        room.conns.clear();
        room.hostConn = null;
        rooms.delete(room.code);
        conn.room = null;
        conn.isHost = false;
      } else if (conn.playerId) {
        room.removePlayer(conn.playerId);
        room.conns.delete(conn.playerId);
        conn.room = null;
        conn.playerId = null;
        broadcast(room);
      }
      return;
    }

    default:
      return;
  }
}

// ---------------------------------------------------------------- 启动

export function start(port = DEFAULT_PORT) {
  const server = http.createServer(serveStatic);

  server.on('error', (err) => {
    if (err && err.code === 'EADDRINUSE') {
      console.error('');
      console.error(`  端口 ${port} 已经被占用了 —— 很可能已经有一个窗口在运行。`);
      console.error(`  不用再启动，直接打开 http://localhost:${port} 就能用。`);
      console.error('  如果确实要重开，先把之前那个黑窗口关掉。');
      console.error('');
      process.exit(1);
    }
    throw err;
  });

  server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'];
    if (!key) { socket.destroy(); return; }
    const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );

    const conn = new Conn(socket);
    conn.onMessage = (raw) => {
      try {
        handleMessage(conn, raw);
      } catch (e) {
        console.error('[msg]', e);
        try { fail(conn, '服务器处理出错'); } catch { /* ignore */ }
      }
    };
    conn.onClose = () => detach(conn);
  });

  // 心跳，防止中间设备回收空闲连接
  const heartbeat = setInterval(() => {
    for (const room of rooms.values()) {
      if (room.hostConn && room.hostConn.open) room.hostConn.writeFrame(0x89, Buffer.alloc(0));
      for (const conn of room.conns.values()) if (conn.open) conn.writeFrame(0x89, Buffer.alloc(0));
    }
  }, 25000);

  // 清理掉线玩家和空房间
  const sweeper = setInterval(() => {
    const now = Date.now();
    for (const [code, room] of rooms) {
      let changed = false;
      if (room.phase === 'lobby') {
        for (const p of [...room.players.values()]) {
          if (!p.connected && p.disconnectedAt && now - p.disconnectedAt > 120000) {
            room.removePlayer(p.id);
            changed = true;
          }
        }
      }
      if (changed) broadcast(room);
      const idle = now - room.updatedAt > 6 * 3600 * 1000;
      if (idle && !room.hostConn && room.conns.size === 0) rooms.delete(code);
    }
  }, 30000);

  heartbeat.unref?.();
  sweeper.unref?.();

  return new Promise((resolve) => {
    server.listen(port, '0.0.0.0', () => {
      const addr = server.address();
      resolve({
        server,
        port: addr.port,
        close() {
          clearInterval(heartbeat);
          clearInterval(sweeper);
          for (const room of rooms.values()) {
            if (room.hostConn) room.hostConn.destroy();
            for (const c of room.conns.values()) c.destroy();
          }
          rooms.clear();
          server.close();
        },
      });
    });
  });
}

export function lanAddresses(port) {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const n of list || []) {
      if (n.family === 'IPv4' && !n.internal) out.push(`http://${n.address}:${port}`);
    }
  }
  return out;
}

const isMain = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;
if (isMain) {
  start(DEFAULT_PORT).then(({ port }) => {
    console.log('');
    console.log('  狼人杀 · 发牌器已启动');
    console.log(`  本机：    http://localhost:${port}`);
    for (const addr of lanAddresses(port)) {
      console.log(`  局域网：  ${addr}   <- 手机连同一个 WiFi 打开这个`);
    }
    console.log('');
    console.log('  手机打不开？检查 Windows 防火墙是否允许了 Node。');
    console.log('  关闭这个窗口 = 停止服务。');
    console.log('');
  });
}
