import { randomBytes } from 'node:crypto';
import type { Server } from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';

const MAX_MEMBERS = 10;
const OFFLINE_MS = 24 * 60 * 60_000;
const token = () => randomBytes(16).toString('base64url');
type Member = { id: string; key: string; name: string; socket: WebSocket | null; offlineAt: number | null };
type Room = { code: string; members: Map<string, Member> };

/** Group text is forwarded in memory and is never written to a history. */
export function attachGroupRooms(http: Server, signaling: WebSocketServer) {
  const wsServer = new WebSocketServer({ noServer: true, maxPayload: 20_000 });
  const rooms = new Map<string, Room>();
  const send = (ws: WebSocket | null, data: object) => {
    if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(data));
  };
  const roster = (room: Room) => {
    const members = [...room.members.values()].map(m => ({ id: m.id, name: m.name, online: !!m.socket }));
    for (const m of room.members.values()) send(m.socket, { t: 'members', members });
  };
  const sweep = () => {
    for (const [code, room] of rooms) {
      let changed = false;
      for (const [key, m] of room.members) {
        if (m.offlineAt !== null && Date.now() - m.offlineAt >= OFFLINE_MS) {
          room.members.delete(key);
          changed = true;
        }
      }
      if (!room.members.size) rooms.delete(code);
      else if (changed) roster(room);
    }
  };
  const timer = setInterval(sweep, 60_000).unref();
  http.on('upgrade', (req, socket, head) => {
    const target = new URL(req.url ?? '/', 'http://localhost').pathname === '/group-ws' ? wsServer : signaling;
    target.handleUpgrade(req, socket, head, ws => target.emit('connection', ws, req));
  });
  wsServer.on('connection', ws => {
    let room: Room | null = null;
    let member: Member | null = null;
    const fail = (code: string) => send(ws, { t: 'error', code });
    const deadline = setTimeout(() => { if (!member) ws.close(); }, 15_000).unref();
    const bind = (r: Room, m: Member) => {
      room = r;
      member = m;
      clearTimeout(deadline);
      const old = m.socket;
      m.socket = ws;
      m.offlineAt = null;
      if (old && old !== ws) old.close();
      send(ws, { t: 'joined', code: r.code, id: m.id, key: m.key });
      roster(r);
    };
    ws.on('message', (raw, binary) => {
      if (binary) return;
      let msg: Record<string, unknown>;
      try {
        const value: unknown = JSON.parse(raw.toString());
        if (!value || typeof value !== 'object' || Array.isArray(value)) return;
        msg = value as Record<string, unknown>;
      } catch { return; }
      if (!member) {
        if (msg.t === 'resume' && typeof msg.code === 'string' && typeof msg.key === 'string') {
          sweep();
          const r = rooms.get(msg.code);
          const m = r?.members.get(msg.key);
          if (!r || !m) return fail('expired');
          return bind(r, m);
        }
        if (msg.t !== 'create' && msg.t !== 'join') return fail('invalid');
        const name = typeof msg.name === 'string' ? Array.from(msg.name.replace(/[\p{C}]/gu, '').trim()).slice(0, 24).join('') : '';
        if (!name) return fail('name');
        sweep();
        let r: Room | undefined;
        if (msg.t === 'create') {
          if (rooms.size >= 1000) return fail('busy');
          r = { code: token(), members: new Map() };
          rooms.set(r.code, r);
        } else {
          r = typeof msg.code === 'string' ? rooms.get(msg.code) : undefined;
          if (!r) return fail('not_found');
          if (r.members.size >= MAX_MEMBERS) return fail('full');
        }
        const m: Member = { id: token(), key: token(), name, socket: null, offlineAt: null };
        r.members.set(m.key, m);
        return bind(r, m);
      }
      if (!room || member.socket !== ws) return;
      if (msg.t === 'leave') {
        room.members.delete(member.key);
        member.socket = null;
        if (!room.members.size) rooms.delete(room.code);
        else roster(room);
        ws.close();
      } else if (msg.t === 'message' && typeof msg.text === 'string') {
        const text = msg.text.trim();
        if (!text || text.length > 4000 || typeof msg.id !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(msg.id)) return;
        const event = { t: 'message', id: msg.id, senderId: member.id, name: member.name, text, ts: Date.now() };
        for (const m of room.members.values()) send(m.socket, event);
      }
    });
    ws.on('close', () => {
      clearTimeout(deadline);
      if (room && member && member.socket === ws) {
        member.socket = null;
        member.offlineAt = Date.now();
        roster(room);
      }
    });
    ws.on('error', () => ws.terminate());
  });
  return { close() { clearInterval(timer); for (const ws of wsServer.clients) ws.terminate(); wsServer.close(); rooms.clear(); } };
}
