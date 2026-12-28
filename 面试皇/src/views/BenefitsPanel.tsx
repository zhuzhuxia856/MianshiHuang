import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Copy, Gift, Megaphone, Users } from 'lucide-react';
import type { BenefitStatus } from '../../shared/contracts';
import { errorMessage } from '../state';
import { useWorkspaceAction, useWorkspaceApi } from '../useWorkspace';
import './benefits.css';

interface Props {
  refreshing: boolean;
  busy: boolean;
  setBusy: (value: boolean) => void;
  disabled: boolean;
  refreshAccount: () => Promise<void>;
}

function duration(seconds: number) {
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  return seconds % 60 ? `${minutes} 分 ${seconds % 60} 秒` : `${minutes} 分钟`;
}

export function BenefitsPanel({ refreshing, busy, setBusy, disabled, refreshAccount }: Props) {
  const coach = useWorkspaceApi();
  const notify = useWorkspaceAction('notify');
  const [status, setStatus] = useState<BenefitStatus | null>(null);
  const [coupon, setCoupon] = useState('');
  const [invitation, setInvitation] = useState('');
  const [pending, setPending] = useState<'redeem' | 'invite' | null>(null);
  const [error, setError] = useState('');
  const mounted = useRef(false);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    if (refreshing || pending) return;
    let active = true;
    // Older billing services may not provide benefits. Keep the rest of the account usable.
    coach.getBenefits().then(result => { if (active) setStatus(result); })
      .catch(() => { if (active) setStatus(null); });
    return () => { active = false; };
  }, [coach, refreshing, pending]);

  if (!status || (!status.enabled && !status.announcement?.trim())) return null;
  const remaining = Math.max(0, status.giftLimitSecondsPerUser - status.giftedSeconds);
  const locked = refreshing || busy || disabled || pending !== null;
  const inviteAvailable = status.inviteEnabled && status.inviteRewardSeconds > 0;
  const canInvite = remaining >= status.inviteRewardSeconds;

  async function submit(event: FormEvent, kind: 'redeem' | 'invite') {
    event.preventDefault();
    const code = (kind === 'redeem' ? coupon : invitation).trim();
    if (locked || !code || !status) return;
    setError(''); setPending(kind); setBusy(true);
    try {
      const next = kind === 'redeem' ? await coach.redeemBenefit(code) : await coach.acceptInvite(code);
      if (!mounted.current) return;
      setStatus(next);
      if (kind === 'redeem') setCoupon(''); else setInvitation('');
      notify(kind === 'redeem' ? '兑换成功，时长已到账' : '已接受邀请，奖励时长已到账');
      await refreshAccount();
    } catch (cause) { setError(errorMessage(cause)); }
    finally { setPending(null); setBusy(false); }
  }

  async function copy(code: string) {
    try { await navigator.clipboard.writeText(code); notify('邀请码已复制'); }
    catch { notify('未能复制，请选中邀请码手动复制', true); }
  }

  return <section className="account-benefits" aria-labelledby="account-benefits-title">
    <div className="section-heading">
      <h2 id="account-benefits-title">福利与公告</h2>
      {status.enabled && <span>累计获赠 {duration(status.giftedSeconds)} · 上限 {duration(status.giftLimitSecondsPerUser)}</span>}
    </div>
    <div className="panel">
      {status.announcement?.trim() && <div className="benefit-announcement"><Megaphone size={16} /><p>{status.announcement}</p></div>}
      {status.enabled && <div className="benefit-content">
        <div>
          <h3><Gift size={16} />兑换面试时长</h3>
          <p>{!status.giftLimitSecondsPerUser ? '目前暂停赠送时长。' : !remaining ? '已达到累计赠送上限。' : '每个兑换码只能使用一次。'}</p>
          {remaining > 0 && <form onSubmit={event => void submit(event, 'redeem')}>
            <input aria-label="时长兑换码" placeholder="输入兑换码" required minLength={3} maxLength={100} autoComplete="off" disabled={locked}
              value={coupon} onChange={event => { setCoupon(event.target.value); setError(''); }} />
            <button type="submit" className="button primary small" disabled={locked || !coupon.trim()}>{pending === 'redeem' ? '兑换中…' : '兑换'}</button>
          </form>}
        </div>
        {inviteAvailable && <div>
          <h3><Users size={16} />邀请好友{status.invited && <span className="pill green">已接受邀请</span>}</h3>
          <p>接受邀请后，双方各得 {duration(status.inviteRewardSeconds)}。每人只能接受一次邀请。</p>
          {!canInvite ? <p>剩余赠送额度不足，暂时无法参与邀请。</p> : <>
            {status.inviteCode && <div className="benefit-share">
              <span>我的邀请码</span><code>{status.inviteCode}</code>
              <button type="button" className="button ghost small" disabled={locked} onClick={() => void copy(status.inviteCode)}><Copy size={13} />复制</button>
            </div>}
            {!status.invited && <form onSubmit={event => void submit(event, 'invite')}>
              <input aria-label="好友邀请码" placeholder="输入好友的邀请码" required minLength={3} maxLength={100} autoComplete="off" disabled={locked}
                value={invitation} onChange={event => { setInvitation(event.target.value); setError(''); }} />
              <button type="submit" className="button secondary small" disabled={locked || !invitation.trim()}>{pending === 'invite' ? '提交中…' : '接受邀请'}</button>
            </form>}
          </>}
        </div>}
      </div>}
    </div>
    {error && <div role="alert" className="callout error">{error}</div>}
  </section>;
}
