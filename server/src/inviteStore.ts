import { randomBytes } from 'node:crypto';
import { TOKEN_PATTERN } from '../../shared/protocol';

export interface InviteRecord {
  readonly token: string;
  readonly inviterId: string;
  readonly alias: string | null;
  readonly createdAt: number;
  readonly expiresAt: number;
}

export type LookupResult =
  | { ok: true; invite: InviteRecord }
  | { ok: false; reason: 'not_found' | 'expired' };

/**
 * 일회성 초대 토큰 저장소 (프로세스 메모리 전용).
 *
 * - peek()    : 읽기 전용. 링크 미리보기/랜딩 단계에서 호출돼도 토큰 상태가 변하지 않는다.
 * - consume() : 단일 스레드에서 동기적으로 삭제 → 동시 수락 두 건 중 하나만 성공 (원자적).
 * - discard() : 거절/취소 시 즉시 폐기.
 * 만료 레코드는 sweepExpired() 에서만 삭제해 초대자에게 만료 알림을 보낼 수 있게 한다.
 */
export class InviteStore {
  private readonly byToken = new Map<string, InviteRecord>();

  constructor(
    private readonly ttlMs: number,
    private readonly now: () => number,
  ) {}

  create(inviterId: string, alias: string | null): InviteRecord {
    const createdAt = this.now();
    const invite: InviteRecord = {
      token: randomBytes(16).toString('base64url'),
      inviterId,
      alias,
      createdAt,
      expiresAt: createdAt + this.ttlMs,
    };
    this.byToken.set(invite.token, invite);
    return invite;
  }

  pendingCount(inviterId: string): number {
    let n = 0;
    for (const r of this.byToken.values()) if (r.inviterId === inviterId) n++;
    return n;
  }

  peek(token: string): LookupResult {
    if (!TOKEN_PATTERN.test(token)) return { ok: false, reason: 'not_found' };
    const invite = this.byToken.get(token);
    if (!invite) return { ok: false, reason: 'not_found' };
    if (invite.expiresAt <= this.now()) return { ok: false, reason: 'expired' };
    return { ok: true, invite };
  }

  consume(token: string): LookupResult {
    const r = this.peek(token);
    if (r.ok) this.byToken.delete(token);
    return r;
  }

  /** inviterId 를 주면 해당 초대자의 토큰만 폐기한다. */
  discard(token: string, onlyInviterId?: string): InviteRecord | null {
    const rec = this.byToken.get(token);
    if (!rec) return null;
    if (onlyInviterId !== undefined && rec.inviterId !== onlyInviterId) return null;
    this.byToken.delete(token);
    return rec;
  }

  revokeAllBy(inviterId: string): InviteRecord[] {
    const out: InviteRecord[] = [];
    for (const [token, rec] of this.byToken) {
      if (rec.inviterId === inviterId) {
        this.byToken.delete(token);
        out.push(rec);
      }
    }
    return out;
  }

  sweepExpired(): InviteRecord[] {
    const t = this.now();
    const out: InviteRecord[] = [];
    for (const [token, rec] of this.byToken) {
      if (rec.expiresAt <= t) {
        this.byToken.delete(token);
        out.push(rec);
      }
    }
    return out;
  }

  get size(): number {
    return this.byToken.size;
  }
}
