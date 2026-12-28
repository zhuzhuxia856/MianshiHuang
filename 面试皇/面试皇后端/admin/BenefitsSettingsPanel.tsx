import { useEffect, useState, type FormEvent } from 'react';
import { Copy, Gift, RefreshCw, Save } from 'lucide-react';
import type { BenefitConfig } from '../src/store';
import { api } from './api';
import './benefits.css';

type AdminBenefitConfig = BenefitConfig & {
  inviteRewardMinutes: number;
  giftLimitMinutesPerUser: number;
};
type Draft = Omit<AdminBenefitConfig, 'inviteRewardMinutes' | 'giftLimitMinutesPerUser'> & {
  inviteRewardMinutes: string;
  giftLimitMinutesPerUser: string;
};
interface IssuedCode { code: string; minutes: number }
const endpoint = '/admin/api/benefits';

function normalizeAdminConfig(config: BenefitConfig | AdminBenefitConfig): AdminBenefitConfig {
  return { ...config,
    inviteRewardMinutes: 'inviteRewardMinutes' in config ? config.inviteRewardMinutes : Math.ceil(config.inviteRewardSeconds / 60),
    giftLimitMinutesPerUser: 'giftLimitMinutesPerUser' in config ? config.giftLimitMinutesPerUser : Math.ceil(config.giftLimitSecondsPerUser / 60) };
}

function draft(config: BenefitConfig | AdminBenefitConfig): Draft {
  const normalized = normalizeAdminConfig(config);
  return { ...normalized, inviteRewardMinutes: String(normalized.inviteRewardMinutes),
    giftLimitMinutesPerUser: String(normalized.giftLimitMinutesPerUser) };
}

export function BenefitsSettingsPanel() {
  const [settings, setSettings] = useState<AdminBenefitConfig | null>(null);
  const [form, setForm] = useState<Draft | null>(null);
  const [revision, setRevision] = useState(0);
  const [busy, setBusy] = useState<'save' | 'issue' | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [minutes, setMinutes] = useState('');
  const [note, setNote] = useState('');
  const [issued, setIssued] = useState<IssuedCode | null>(null);
  const [codeError, setCodeError] = useState('');
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    let active = true;
    setError('');
    api<BenefitConfig | AdminBenefitConfig>(endpoint).then(result => {
      const normalized = normalizeAdminConfig(result);
      if (active) { setSettings(normalized); setForm(draft(normalized)); }
    }).catch(cause => { if (active) setError(cause instanceof Error ? cause.message : '读取福利设置失败'); });
    return () => { active = false; };
  }, [revision]);

  function change(patch: Partial<Draft>) {
    setForm(current => current ? { ...current, ...patch } : current);
    setError(''); setNotice('');
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!form || busy) return;
    const inviteRewardMinutes = Number(form.inviteRewardMinutes);
    const giftLimitMinutesPerUser = Number(form.giftLimitMinutesPerUser);
    const config: AdminBenefitConfig = { ...form, announcement: form.announcement.trim(), inviteRewardMinutes, giftLimitMinutesPerUser,
      inviteRewardSeconds: inviteRewardMinutes * 60, giftLimitSecondsPerUser: giftLimitMinutesPerUser * 60 };
    setBusy('save'); setError(''); setNotice('');
    try {
      const saved = normalizeAdminConfig(await api<BenefitConfig | AdminBenefitConfig>(endpoint, { method: 'PUT', body: JSON.stringify(config) }));
      setSettings(saved); setForm(draft(saved)); setNotice('福利设置和公告已保存。');
    } catch (cause) { setError(cause instanceof Error ? cause.message : '保存失败'); }
    finally { setBusy(null); }
  }

  async function issue(event: FormEvent) {
    event.preventDefault();
    if (busy || issued) return;
    setBusy('issue'); setCodeError(''); setCopied(false);
    try {
      const result = await api<{ code: string; minutes?: number; seconds?: number }>(endpoint + '/codes', {
        method: 'POST', body: JSON.stringify({ minutes: Number(minutes), seconds: Number(minutes) * 60, note: note.trim() }),
      });
      setIssued({ code: result.code, minutes: result.minutes ?? Math.ceil((result.seconds ?? 0) / 60) });
    } catch (cause) { setCodeError(cause instanceof Error ? cause.message : '生成兑换码失败'); }
    finally { setBusy(null); }
  }

  async function copy(code: string) {
    try { await navigator.clipboard.writeText(code); setCopied(true); setCodeError(''); }
    catch { setCodeError('未能复制，请选中兑换码手动复制。'); }
  }

  if (!settings || !form) return error
    ? <div role="alert" className="alert">{error} <button type="button" className="button test-button" onClick={() => setRevision(value => value + 1)}><RefreshCw size={14} />重试</button></div>
    : <p role="status">正在读取福利设置…</p>;

  const limit = Number(form.giftLimitMinutesPerUser);
  const reward = Number(form.inviteRewardMinutes);
  const requestedMinutes = Number(minutes);
  const validForRedemption = !minutes || (settings.enabled && Number.isSafeInteger(requestedMinutes) && requestedMinutes > 0 &&
    requestedMinutes <= settings.giftLimitMinutesPerUser && settings.giftLimitMinutesPerUser > 0);
  return <div className="benefit-settings">
    <form className="provider-config" onSubmit={save}>
      <fieldset disabled={busy !== null}>
        <section className="config-section">
          <div className="config-section-head"><div><h2>账户公告</h2><p>保存后在登录用户的账户页显示，留空即可撤下。公告可独立于赠送活动发布。</p></div></div>
          <div className="config-fields">
            <div className="config-field config-wide">
              <label htmlFor="benefit-announcement">公告内容（{[...form.announcement].length} / 500）</label>
              <textarea id="benefit-announcement" rows={4} value={form.announcement}
                onChange={event => change({ announcement: [...event.target.value].slice(0, 500).join('') })} />
            </div>
          </div>
        </section>
        <section className="config-section">
          <div className="config-section-head"><div><h2>赠送时长</h2><p>兑换码和邀请奖励共用每人累计上限。已赠时长用完后，赠送额度不会恢复。</p></div></div>
          <div className="benefit-switches">
            <label><input type="checkbox" checked={form.enabled} onChange={event => change({ enabled: event.target.checked })} />开启赠送活动</label>
            <label><input type="checkbox" checked={form.inviteEnabled} disabled={!form.enabled} onChange={event => change({ inviteEnabled: event.target.checked })} />允许邀请好友</label>
          </div>
          <div className="config-fields">
            <div className="config-field">
              <label htmlFor="benefit-limit">每人累计上限（分钟，0–10080）</label>
              <input id="benefit-limit" type="number" min={0} max={10080} step={1} required value={form.giftLimitMinutesPerUser}
                onChange={event => change({ giftLimitMinutesPerUser: event.target.value })} />
            </div>
            <div className="config-field">
              <label htmlFor="benefit-reward">每次邀请双方各得（分钟，0–1440）</label>
              <input id="benefit-reward" type="number" min={0} max={1440} step={1} required value={form.inviteRewardMinutes}
                onChange={event => change({ inviteRewardMinutes: event.target.value })} />
            </div>
          </div>
          <p className="config-hint">{!form.enabled ? '赠送活动关闭时，用户无法兑换或参与邀请。'
            : !limit ? '累计上限为 0，用户无法获得赠送时长。'
              : form.inviteEnabled && (!reward || reward > limit) ? '邀请奖励须大于 0 且不超过每人上限，否则用户无法参与邀请。'
                : '每人最多接受一次邀请。双方剩余额度均须足够，才能同时到账。'}</p>
        </section>
        <div className="config-actions">
          <span role={error ? 'alert' : 'status'} className={error ? 'alert' : notice ? 'notice' : undefined}>{error || notice || '修改后请保存设置。'}</span>
          <button type="submit" className="button primary"><Save size={15} />{busy === 'save' ? '保存中…' : '保存设置'}</button>
        </div>
      </fieldset>
    </form>

    <form className="provider-config" onSubmit={issue}>
      <fieldset disabled={busy !== null}>
        <section className="config-section">
          <div className="config-section-head"><div><h2>单次兑换码</h2><p>每个码只能使用一次。生成后请立即复制，离开页面后无法再次查看完整兑换码。</p></div></div>
          {issued ? <div className="benefit-code" role="status">
            <span>可兑换 {issued.minutes} 分钟</span><code>{issued.code}</code>
            <button type="button" className="button test-button" onClick={() => void copy(issued.code)}><Copy size={14} />{copied ? '已复制' : '复制兑换码'}</button>
            <button type="button" className="button test-button" onClick={() => { setIssued(null); setNote(''); setCodeError(''); }}>已保存，关闭展示</button>
          </div> : <>
            <div className="config-fields">
              <div className="config-field">
                <label htmlFor="benefit-minutes">兑换时长（分钟，1–1440）</label>
                <input id="benefit-minutes" type="number" step={1} min={1} max={1440} required value={minutes}
                  onChange={event => setMinutes(event.target.value)} />
              </div>
              <div className="config-field">
                <label htmlFor="benefit-note">备注（可选，最多 80 字）</label>
                <input id="benefit-note" value={note} onChange={event => setNote([...event.target.value].slice(0, 80).join(''))} />
              </div>
            </div>
            {!validForRedemption && <p className="config-hint">当前已保存的设置未开启赠送或累计上限不足。可以预先生成兑换码，调整并保存设置后用户才能兑换。</p>}
          </>}
          {codeError && <p role="alert" className="alert">{codeError}</p>}
        </section>
        {!issued && <div className="config-actions">
          <span>每次生成 1 个兑换码。</span>
          <button type="submit" className="button primary" disabled={!minutes}><Gift size={15} />{busy === 'issue' ? '生成中…' : '生成兑换码'}</button>
        </div>}
      </fieldset>
    </form>
  </div>;
}
