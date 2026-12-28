import { reactive } from 'vue';

export interface GroupMember { id: string; name: string; online: boolean }
export interface GroupMessage { id: string; senderId: string; name: string; text: string; ts: number }
type Entry = { t: 'create'; name: string } | { t: 'join'; name: string; code: string };

export const group = reactive({
  code: '', id: '', key: '', connected: false, connecting: false, error: '',
  members: [] as GroupMember[], messages: [] as GroupMessage[],
});

let socket: WebSocket | null = null;
let retry: ReturnType<typeof setTimeout> | null = null;
let attempt = 0;
let generation = 0;

function endpoint(base: string) {
  const url = new URL(base);
  url.pathname = '/group-ws';
  url.search = '';
  url.hash = '';
  return url.toString();
}

function connect(base: string, entry?: Entry) {
  const gen = ++generation;
  if (retry) clearTimeout(retry);
  group.connecting = true;
  group.error = '';
  let ws: WebSocket;
  try { ws = new WebSocket(endpoint(base)); }
  catch { group.connecting = false; group.error = '서버 주소를 확인해 주세요.'; return; }
  socket = ws;
  const timeout = setTimeout(() => ws.close(), 60_000);
  ws.onopen = () => {
    if (gen !== generation) return ws.close();
    ws.send(JSON.stringify(entry ?? { t: 'resume', code: group.code, key: group.key }));
  };
  ws.onmessage = ev => {
    if (gen !== generation || typeof ev.data !== 'string') return;
    let m;
    try { m = JSON.parse(ev.data); } catch { return; }
    if (!m || typeof m !== 'object') return;
    if (m.t === 'joined' && typeof m.code === 'string' && typeof m.id === 'string' && typeof m.key === 'string') {
      clearTimeout(timeout);
      group.code = m.code; group.id = m.id; group.key = m.key;
      group.connected = true; group.connecting = false; attempt = 0;
    } else if (m.t === 'members' && Array.isArray(m.members)) {
      group.members = m.members;
    } else if (m.t === 'message' && typeof m.id === 'string' && typeof m.text === 'string' && typeof m.name === 'string') {
      if (!group.messages.some(x => x.id === m.id && x.senderId === m.senderId)) group.messages.push(m);
    } else if (m.t === 'error') {
      clearTimeout(timeout);
      const errors: Record<string, string> = { full: '방은 최대 10명까지 참여할 수 있어요.', not_found: '방 코드를 찾을 수 없어요.', expired: '방 연결이 만료되었어요.', busy: '서버가 혼잡해요.', name: '이름을 입력해 주세요.' };
      group.error = errors[m.code] ?? '요청을 처리하지 못했어요.';
      if (m.code === 'expired') { group.code = ''; group.key = ''; group.id = ''; group.members = []; group.messages = []; }
      ws.close();
    }
  };
  ws.onclose = () => {
    clearTimeout(timeout);
    if (gen !== generation) return;
    socket = null; group.connected = false; group.connecting = false;
    if (group.key) {
      retry = setTimeout(() => connect(base), Math.min(30_000, 1000 * 2 ** Math.min(attempt++, 5)));
    } else if (!group.error) group.error = '서버에 연결하지 못했어요.';
  };
  ws.onerror = () => { /* close handles retry */ };
}

export function enterGroup(base: string, entry: Entry) {
  if (group.connecting || group.key) return;
  connect(base, entry);
}

export function sendGroup(text: string): boolean {
  const value = text.trim();
  if (!value || value.length > 4000 || !group.connected || socket?.readyState !== WebSocket.OPEN) return false;
  socket.send(JSON.stringify({ t: 'message', id: crypto.randomUUID(), text: value }));
  return true;
}

export function leaveGroup() {
  ++generation;
  if (retry) clearTimeout(retry);
  retry = null;
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ t: 'leave' }));
  socket?.close(); socket = null; attempt = 0;
  Object.assign(group, { code: '', id: '', key: '', connected: false, connecting: false, error: '', members: [], messages: [] });
}
