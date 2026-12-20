/**
 * 테스트용 인메모리 Supabase Realtime 허브.
 *
 * 실제 Supabase Realtime 의 Broadcast + Presence 의미만 흉내낸다:
 *  - 채널(topic) 구독/해제, SUBSCRIBED 콜백(TIMED_OUT 실패 주입 가능)
 *  - Broadcast 전달(self:false 옵션 존중), 모든 페이로드는 JSON 직렬화(실제와 동일한 제한)
 *  - Presence 추적/해제와 'sync'/'join'/'leave' 이벤트, presenceState()
 * 두 클라이언트(같은 FakeSupabaseClient 허브 공유)가 같은 topic 에 붙으면 실제처럼 서로 보인다.
 */
type Callback = (payload: Record<string, unknown>) => void;
type StatusCallback = (status: string, err?: Error) => void;

interface Topic {
  subs: Set<FakeChannel>;
  /** presence key → 최신 메타 */
  presence: Map<string, { meta: Record<string, unknown>; channel: FakeChannel }>;
}

export class FakeSupabaseHub {
  readonly topics = new Map<string, Topic>();
  /** 다음 구독들을 TIMED_OUT 으로 실패시킨다 */
  failSubscribe = false;
  delayMs = 0;
  /** Broadcast 로 나간 모든 페이로드(JSON) — 무저장/내용 유출 검증용 */
  readonly sent: string[] = [];
  readonly topicsCreated: string[] = [];
  private syncScheduled = new Set<Topic>();

  client(): FakeSupabaseClient {
    return new FakeSupabaseClient(this);
  }

  private topicOf(name: string): Topic {
    let t = this.topics.get(name);
    if (!t) this.topics.set(name, (t = { subs: new Set(), presence: new Map() }));
    return t;
  }

  subscribe(ch: FakeChannel, cb: StatusCallback) {
    setTimeout(() => {
      if (this.failSubscribe) {
        cb('TIMED_OUT');
        return;
      }
      const t = this.topicOf(ch.topic);
      t.subs.add(ch);
      ch.joined = true;
      ch.lastKeys = new Set();
      cb('SUBSCRIBED');
      this.scheduleSync(t);
    }, this.delayMs);
  }

  track(ch: FakeChannel, meta: Record<string, unknown>) {
    const t = this.topicOf(ch.topic);
    t.presence.set(ch.presenceKey, { meta: JSON.parse(JSON.stringify(meta)) as Record<string, unknown>, channel: ch });
    this.scheduleSync(t);
  }

  private scheduleSync(t: Topic) {
    if (this.syncScheduled.has(t)) return;
    this.syncScheduled.add(t);
    setTimeout(() => {
      this.syncScheduled.delete(t);
      this.syncNow(t);
    }, this.delayMs);
  }

  private syncNow(t: Topic) {
    const state: Record<string, Array<Record<string, unknown>>> = {};
    for (const [k, v] of t.presence) state[k] = [v.meta];
    const keys = Object.keys(state);
    for (const sub of [...t.subs]) {
      if (!sub.joined) continue;
      const joined = keys.filter((k) => !sub.lastKeys.has(k));
      const left = [...sub.lastKeys].filter((k) => !(k in state));
      sub.lastKeys = new Set(keys);
      if (joined.length) sub.emitPresence('join', { joinedKeys: joined });
      if (left.length) sub.emitPresence('leave', { leftKeys: left });
      sub.emitPresence('sync', {});
    }
  }

  broadcast(from: FakeChannel, event: string, payload: unknown) {
    const t = this.topicOf(from.topic);
    const json = JSON.stringify(payload ?? {});
    this.sent.push(json);
    const data = JSON.parse(json) as Record<string, unknown>;
    for (const sub of [...t.subs]) {
      if (!sub.joined) continue;
      if (sub === from && sub.selfOption !== true) continue; // 기본 self:false
      for (const fn of [...(sub.broadcastHandlers.get(event) ?? [])]) {
        setTimeout(() => {
          if (sub.joined) fn({ type: 'broadcast', event, payload: data });
        }, this.delayMs);
      }
    }
  }

  presenceState(ch: FakeChannel): Record<string, Array<Record<string, unknown>>> {
    const t = this.topics.get(ch.topic);
    const out: Record<string, Array<Record<string, unknown>>> = {};
    if (!t) return out;
    for (const [k, v] of t.presence) out[k] = [v.meta];
    return out;
  }

  unsubscribe(ch: FakeChannel) {
    const t = this.topics.get(ch.topic);
    if (!t) return;
    if (!ch.joined) return;
    ch.joined = false;
    t.subs.delete(ch);
    const cur = t.presence.get(ch.presenceKey);
    if (cur && cur.channel === ch) t.presence.delete(ch.presenceKey);
    this.scheduleSync(t);
    ch.subscribeCbs.forEach((cb) => cb('CLOSED'));
  }
}

export class FakeSupabaseClient {
  readonly channels: FakeChannel[] = [];
  readonly realtime = {
    disconnect: () => undefined,
    connect: () => undefined,
  };
  constructor(readonly hub: FakeSupabaseHub) {}

  channel(topic: string, opts?: { config?: { broadcast?: { self?: boolean }; presence?: { key?: string } } }): FakeChannel {
    const ch = new FakeChannel(this.hub, topic, opts);
    this.channels.push(ch);
    this.hub.topicsCreated.push(topic);
    return ch;
  }

  async removeChannel(ch: FakeChannel): Promise<string> {
    ch.unsubscribe();
    return 'ok';
  }

  async removeAllChannels(): Promise<string[]> {
    const out = this.channels.map((c) => (c.unsubscribe(), 'ok'));
    return out;
  }
}

export class FakeChannel {
  joined = false;
  readonly broadcastHandlers = new Map<string, Callback[]>();
  readonly presenceHandlers = new Map<string, Callback[]>();
  readonly subscribeCbs: StatusCallback[] = [];
  readonly selfOption: boolean | undefined;
  readonly presenceKey: string;
  lastKeys = new Set<string>();

  constructor(
    readonly hub: FakeSupabaseHub,
    readonly topic: string,
    opts?: { config?: { broadcast?: { self?: boolean }; presence?: { key?: string } } },
  ) {
    this.selfOption = opts?.config?.broadcast?.self;
    this.presenceKey = opts?.config?.presence?.key ?? `anon-${Math.random().toString(36).slice(2)}`;
  }

  on(type: string, filter: Record<string, string>, cb: Callback): this {
    if (type === 'broadcast') {
      const key = filter.event;
      const list = this.broadcastHandlers.get(key) ?? [];
      list.push(cb);
      this.broadcastHandlers.set(key, list);
    } else if (type === 'presence') {
      const key = filter.event;
      const list = this.presenceHandlers.get(key) ?? [];
      list.push(cb);
      this.presenceHandlers.set(key, list);
    }
    return this;
  }

  subscribe(cb?: StatusCallback): this {
    if (cb) {
      this.subscribeCbs.push(cb);
      this.hub.subscribe(this, cb);
    }
    return this;
  }

  send(args: { type: string; event: string; payload: unknown }): Promise<string> {
    if (!this.joined) return Promise.resolve('timed out');
    this.hub.broadcast(this, args.event, args.payload);
    return Promise.resolve('ok');
  }

  track(meta: Record<string, unknown>): Promise<string> {
    this.hub.track(this, meta);
    return Promise.resolve('ok');
  }

  untrack(): Promise<string> {
    this.hub.unsubscribe(this);
    return Promise.resolve('ok');
  }

  unsubscribe(): Promise<string> {
    this.hub.unsubscribe(this);
    return Promise.resolve('ok');
  }

  emitPresence(event: string, payload: Record<string, unknown>) {
    for (const fn of [...(this.presenceHandlers.get(event) ?? [])]) fn({ type: 'presence', event, ...payload });
  }

  presenceState(): Record<string, Array<Record<string, unknown>>> {
    return this.hub.presenceState(this);
  }
}
