import { afterEach, expect, it } from 'vitest';
import WebSocket from 'ws';
import { DEFAULT_SERVER_CONFIG } from '../src/config';
import { createSignalingServer } from '../src/server';

const sockets: WebSocket[] = [];
let server: ReturnType<typeof createSignalingServer> | null = null;
async function client(port: number) {
  const ws = new WebSocket('ws://127.0.0.1:' + port + '/group-ws');
  sockets.push(ws);
  const inbox: Record<string, any>[] = [];
  ws.on('message', data => inbox.push(JSON.parse(data.toString())));
  await new Promise<void>((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  return {
    ws,
    send: (value: object) => ws.send(JSON.stringify(value)),
    async next(type: string) {
      for (let i = 0; i < 400; i++) {
        const index = inbox.findIndex(m => m.t === type);
        if (index >= 0) return inbox.splice(index, 1)[0];
        await new Promise(r => setTimeout(r, 5));
      }
      throw new Error('timeout: ' + type);
    },
  };
}
afterEach(async () => {
  for (const ws of sockets.splice(0)) ws.terminate();
  await server?.close();
  server = null;
});
it('ten members exchange text, an eleventh is rejected, and a member can resume', async () => {
  server = createSignalingServer({ ...DEFAULT_SERVER_CONFIG, host: '127.0.0.1', port: 0 });
  const port = await server.listen();
  const first = await client(port);
  first.send({ t: 'create', name: '첫째' });
  const joined = await first.next('joined');
  const others = [];
  for (let i = 1; i < 10; i++) {
    const c = await client(port);
    c.send({ t: 'join', code: joined.code, name: '참여자' + i });
    await c.next('joined');
    others.push(c);
  }
  const extra = await client(port);
  extra.send({ t: 'join', code: joined.code, name: '열한째' });
  expect(await extra.next('error')).toMatchObject({ code: 'full' });
  first.send({ t: 'message', id: 'msg1', text: '안녕하세요' });
  for (const c of [first, ...others]) expect(await c.next('message')).toMatchObject({ name: '첫째', text: '안녕하세요' });
  first.ws.close();
  await new Promise(r => setTimeout(r, 30));
  const resumed = await client(port);
  resumed.send({ t: 'resume', code: joined.code, key: joined.key });
  expect(await resumed.next('joined')).toMatchObject({ id: joined.id });
  resumed.send({ t: 'leave' });
  await new Promise(r => setTimeout(r, 30));
  const replacement = await client(port);
  replacement.send({ t: 'join', code: joined.code, name: '새 참여자' });
  expect(await replacement.next('joined')).toMatchObject({ code: joined.code });
});
