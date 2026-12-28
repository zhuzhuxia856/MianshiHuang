import { afterEach, describe, expect, it } from 'vitest';
import { BillingStore } from './store';

const stores: BillingStore[] = [];
function createStore(): BillingStore {
  const store = new BillingStore(':memory:');
  stores.push(store);
  return store;
}
afterEach(() => { for (const store of stores.splice(0)) store.close(); });

describe('optional benefits', () => {
  it('defaults disabled and does not create invite codes before activation', () => {
    const store = createStore();
    const account = store.issueDevToken('benefit-default').account;
    expect(store.benefitStatus(account.id)).toMatchObject({ enabled: false, announcement: '', inviteEnabled: false,
      inviteCode: '', inviteRewardSeconds: 0, giftLimitSecondsPerUser: 0, giftedSeconds: 0, invited: false });
    expect(store.db.prepare('SELECT count(*) AS count FROM invite_codes').get()).toEqual({ count: 0 });
    expect(account.balanceSeconds).toBe(0);
  });

  it('redeems a code once, respects the cumulative gift cap and keeps purchase accounting separate', () => {
    const store = createStore();
    const user = store.issueDevToken('benefit-redeem').account;
    store.setBenefitConfig({ enabled: true, announcement: '活动公告', inviteEnabled: false,
      inviteRewardSeconds: 0, giftLimitSecondsPerUser: 100 }, 10, 'operator');
    const code = store.createBenefitCode(60, '活动测试', 11, 'operator');
    expect(store.redeemBenefit(user.id, code.code, 12).balanceSeconds).toBe(60);
    expect(() => store.redeemBenefit(user.id, code.code, 13)).toThrow('已使用');
    expect(() => store.redeemBenefit(user.id, store.createBenefitCode(41).code, 14)).toThrow('赠送时长上限');
    expect(store.benefitStatus(user.id)).toMatchObject({ giftedSeconds: 60, announcement: '活动公告' });
    expect(store.accountUsage(user.id).purchasedSeconds).toBe(0);
    expect(store.db.prepare("SELECT count(*) AS count FROM ledger WHERE user_id=? AND reference LIKE 'benefit:%'").get(user.id)).toEqual({ count: 1 });
    expect(store.db.prepare('SELECT actor, action FROM benefit_admin_audit ORDER BY created_at, rowid').all()).toEqual([
      { actor: 'operator', action: 'update-settings' }, { actor: 'operator', action: 'create-code' },
      { actor: 'admin', action: 'create-code' },
    ]);
  });

  it('rewards inviter and invitee exactly once and rejects self, reciprocal and circular invitations', () => {
    const store = createStore();
    const a = store.issueDevToken('invite-a').account;
    const b = store.issueDevToken('invite-b').account;
    const c = store.issueDevToken('invite-c').account;
    store.setBenefitConfig({ enabled: true, announcement: '', inviteEnabled: true,
      inviteRewardSeconds: 30, giftLimitSecondsPerUser: 120 });
    const aCode = store.benefitStatus(a.id).inviteCode;
    const bCode = store.benefitStatus(b.id).inviteCode;
    const cCode = store.benefitStatus(c.id).inviteCode;
    expect(aCode).not.toBe('');
    expect(store.benefitStatus(a.id).inviteCode).toBe(aCode);
    expect(() => store.inviteBenefit(a.id, aCode)).toThrow('自己的');
    expect(store.inviteBenefit(b.id, aCode).balanceSeconds).toBe(30);
    expect(store.getAccount(a.id).balanceSeconds).toBe(30);
    expect(() => store.inviteBenefit(b.id, aCode)).toThrow('参与过');
    expect(() => store.inviteBenefit(a.id, bCode)).toThrow('循环');
    expect(store.inviteBenefit(c.id, bCode).balanceSeconds).toBe(30);
    expect(store.getAccount(b.id).balanceSeconds).toBe(60);
    expect(() => store.inviteBenefit(a.id, cCode)).toThrow('循环');
    expect(store.accountUsage(a.id).purchasedSeconds).toBe(0);
    expect(store.db.prepare('SELECT count(*) AS count FROM benefit_invites').get()).toEqual({ count: 2 });
  });

  it('rejects gifts for disabled users and invitations that exceed the inviter cap', () => {
    const store = createStore();
    const inviter = store.issueDevToken('invite-disabled-inviter').account;
    const invitee = store.issueDevToken('invite-disabled-invitee').account;
    store.setBenefitConfig({ enabled: true, announcement: '', inviteEnabled: true,
      inviteRewardSeconds: 40, giftLimitSecondsPerUser: 40 });
    const code = store.benefitStatus(inviter.id).inviteCode;
    store.db.prepare("UPDATE users SET status='disabled' WHERE id=?").run(inviter.id);
    expect(() => store.inviteBenefit(invitee.id, code)).toThrow('邀请人账户已停用');
    store.db.prepare("UPDATE users SET status='active' WHERE id=?").run(inviter.id);
    expect(store.inviteBenefit(invitee.id, code).balanceSeconds).toBe(40);
    const other = store.issueDevToken('invite-other').account;
    expect(() => store.inviteBenefit(other.id, code)).toThrow('赠送时长上限');
    store.db.prepare("UPDATE users SET status='disabled' WHERE id=?").run(other.id);
    const gift = store.createBenefitCode(1).code;
    expect(() => store.redeemBenefit(other.id, gift)).toThrow('账户已停用');
  });

  it('validates setting and code bounds without changing configuration on failure', () => {
    const store = createStore();
    const original = store.getBenefitConfig();
    expect(() => store.setBenefitConfig({ ...original, announcement: 'x'.repeat(501) })).toThrow();
    expect(() => store.setBenefitConfig({ ...original, inviteRewardSeconds: 86_401 })).toThrow();
    expect(() => store.setBenefitConfig({ ...original, giftLimitSecondsPerUser: 604_801 })).toThrow();
    expect(() => store.createBenefitCode(0)).toThrow();
    expect(() => store.createBenefitCode(60, 'x'.repeat(81))).toThrow();
    expect(store.getBenefitConfig()).toEqual(original);
  });
});
