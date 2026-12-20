/**
 * 거절/차단 후 재초대 쿨다운 (프로세스 메모리 전용, 연결 단위 임시 ID 기준).
 *
 * - inviter 쿨다운: 거절당한 초대자가 곧바로 새 초대를 만드는 것을 막는다.
 * - pair 차단    : "차단"을 선택한 초대받은 사람이, 같은 초대자의 이후 초대를 열어보지 못하게 한다.
 *   초대자에게는 차단 여부를 알리지 않는다(거절과 동일하게 보임).
 */
export class CooldownRegistry {
  private readonly inviterUntil = new Map<string, number>();
  /** inviteeId → (inviterId → until) */
  private readonly blocks = new Map<string, Map<string, number>>();

  constructor(private readonly now: () => number) {}

  startInviterCooldown(inviterId: string, ms: number): void {
    this.inviterUntil.set(inviterId, this.now() + ms);
  }

  inviterRemaining(inviterId: string): number {
    const until = this.inviterUntil.get(inviterId);
    return until === undefined ? 0 : Math.max(0, until - this.now());
  }

  block(inviteeId: string, inviterId: string, ms: number): void {
    let m = this.blocks.get(inviteeId);
    if (!m) this.blocks.set(inviteeId, (m = new Map()));
    m.set(inviterId, this.now() + ms);
  }

  blockRemaining(inviteeId: string, inviterId: string): number {
    const until = this.blocks.get(inviteeId)?.get(inviterId);
    return until === undefined ? 0 : Math.max(0, until - this.now());
  }

  /** 연결 종료 시 해당 ID 가 얽힌 항목 제거 (메모리 누수 방지) */
  forget(clientId: string): void {
    this.inviterUntil.delete(clientId);
    this.blocks.delete(clientId);
    for (const m of this.blocks.values()) m.delete(clientId);
  }

  sweep(): void {
    const t = this.now();
    for (const [k, until] of this.inviterUntil) if (until <= t) this.inviterUntil.delete(k);
    for (const [invitee, m] of this.blocks) {
      for (const [inviter, until] of m) if (until <= t) m.delete(inviter);
      if (m.size === 0) this.blocks.delete(invitee);
    }
  }
}
