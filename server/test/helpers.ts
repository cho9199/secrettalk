import WebSocket from 'ws';
import type { S2C } from '../../shared/protocol';

export class TestClient {
  private inbox: S2C[] = [];
  private waiters: Array<() => void> = [];
  private n = 0;
  clientId = '';

  private constructor(readonly ws: WebSocket) {
    ws.on('message', (d, isBinary) => {
      if (isBinary) return;
      this.inbox.push(JSON.parse(d.toString()) as S2C);
      this.waiters.splice(0).forEach((w) => w());
    });
  }

  static async connect(port: number): Promise<TestClient> {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    const c = new TestClient(ws);
    await new Promise<void>((res, rej) => {
      ws.once('open', () => res());
      ws.once('error', rej);
    });
    const hello = await c.next('hello');
    c.clientId = hello.clientId;
    return c;
  }

  send(msg: Record<string, unknown>): void {
    this.ws.send(JSON.stringify(msg));
  }

  sendRaw(data: string | Buffer, binary = false): void {
    this.ws.send(data, { binary });
  }

  async next<T extends S2C['t']>(type: T, timeoutMs = 2000): Promise<Extract<S2C, { t: T }>> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const i = this.inbox.findIndex((m) => m.t === type);
      if (i >= 0) return this.inbox.splice(i, 1)[0] as Extract<S2C, { t: T }>;
      const left = deadline - Date.now();
      if (left <= 0) throw new Error(`timeout waiting for ${type}; inbox=${JSON.stringify(this.inbox.map((m) => m.t))}`);
      await new Promise<void>((res) => {
        const t = setTimeout(res, left);
        this.waiters.push(() => {
          clearTimeout(t);
          res();
        });
      });
    }
  }

  /** reqId 가 같은 응답을 기다린다(타입 무관) */
  async request(msg: Record<string, unknown>): Promise<S2C> {
    const reqId = `q${++this.n}`;
    this.send({ ...msg, reqId });
    const deadline = Date.now() + 2000;
    for (;;) {
      const i = this.inbox.findIndex((m) => 'reqId' in m && m.reqId === reqId);
      if (i >= 0) return this.inbox.splice(i, 1)[0];
      if (Date.now() > deadline) throw new Error(`no response for ${String(msg.t)}`);
      await new Promise((r) => setTimeout(r, 5));
    }
  }

  async expectNone(type: S2C['t'], ms = 80): Promise<void> {
    await new Promise((r) => setTimeout(r, ms));
    if (this.inbox.some((m) => m.t === type)) throw new Error(`unexpected ${type}`);
  }

  async close(): Promise<void> {
    if (this.ws.readyState === WebSocket.CLOSED) return;
    await new Promise<void>((res) => {
      this.ws.once('close', () => res());
      this.ws.close();
    });
  }
}

export async function settle(ms = 30): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
}
