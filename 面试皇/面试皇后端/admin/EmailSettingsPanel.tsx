import { useEffect, useState, type FormEvent } from 'react';
import { Mail, RefreshCw, Save, Send } from 'lucide-react';
import type { EmailSettings } from '../src/emailSettings';
import { api } from './api';

type Form = Omit<EmailSettings, 'password'>;
interface Status extends Form {
  passwordConfigured: boolean; updatedAt: number | null; ready: boolean;
  unavailableReason: string | null; canEdit: boolean; developmentAllowed: boolean;
  lastDeliveryFailure: string | null;
}
interface MailItem { id: string; recipient: string; purpose: string; code: string; createdAt: number; expiresAt: number }
const date = (value: number) => new Date(value).toLocaleTimeString('zh-CN');
const editable = (status: Status): Form => ({
  enabled: status.enabled, mode: status.mode, registrationEnabled: status.registrationEnabled,
  host: status.host, port: status.port, security: status.security, username: status.username,
  fromAddress: status.fromAddress, fromName: status.fromName,
});

export function EmailSettingsPanel() {
  const [status, setStatus] = useState<Status | null>(null);
  const [form, setForm] = useState<Form | null>(null);
  const [password, setPassword] = useState('');
  const [clearPassword, setClearPassword] = useState(false);
  const [recipient, setRecipient] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [inbox, setInbox] = useState<MailItem[]>([]);
  const [loadingInbox, setLoadingInbox] = useState(false);
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    let active = true;
    api<Status>('/admin/api/email-config').then(result => {
      if (active) { setStatus(result); setForm(editable(result)); setError(''); }
    }).catch(cause => { if (active) setError(cause.message); });
    return () => { active = false; };
  }, [revision]);

  async function refreshInbox() {
    setLoadingInbox(true);
    try { setInbox((await api<{ items: MailItem[] }>('/admin/api/email-dev-inbox?limit=20')).items); setError(''); }
    catch (cause) { setError(cause instanceof Error ? cause.message : '收件箱读取失败'); }
    finally { setLoadingInbox(false); }
  }

  function field<K extends keyof Form>(name: K, value: Form[K]) {
    setForm(current => current ? { ...current, [name]: value } : current); setNotice('');
  }

  const draft = () => ({ ...form, ...(clearPassword ? { clearPassword: true } : password ? { password } : {}) });
  async function save(event: FormEvent) {
    event.preventDefault();
    if (!form || busy) return;
    if (clearPassword && !window.confirm('确定清除已保存的 SMTP 密码吗？')) return;
    setBusy(true); setError(''); setNotice('');
    try {
      const result = await api<Status>('/admin/api/email-config', { method: 'PUT', body: JSON.stringify(draft()) });
      setStatus(result); setForm(editable(result)); setPassword(''); setClearPassword(false); setInbox([]);
      setNotice('邮件配置已保存，新验证码申请将使用这份配置。');
    } catch (cause) { setError(cause instanceof Error ? cause.message : '保存失败'); }
    finally { setBusy(false); }
  }

  async function test(event: FormEvent) {
    event.preventDefault();
    if (!recipient || busy) return;
    setBusy(true); setError(''); setNotice('');
    try {
      const result = await api<{ message: string }>('/admin/api/email-config/test', {
        method: 'POST', body: JSON.stringify({ recipient, draft: draft() }),
      });
      setNotice(result.message + '。本次测试未保存配置。');
    } catch (cause) { setError(cause instanceof Error ? cause.message : '测试失败'); }
    finally { setBusy(false); }
  }

  if (!status || !form) return <section className="provider-config email-panel">
    {error ? <div className="alert" role="alert">{error}<button className="button" onClick={() => setRevision(value => value + 1)}>重试</button></div>
      : <div className="loading-inline">正在读取邮件服务…</div>}
  </section>;
  return <section className="provider-config email-panel" aria-label="邮箱注册与邮件服务">
    <form onSubmit={event => void save(event)}>
      <div className="config-section">
        <div className="config-section-head"><div><h2><Mail size={17} /> 邮箱注册与邮件服务</h2><p>为用户发送注册验证码和找回密码验证码</p></div>
          <span className={'status ' + (status.ready ? 'active' : '')}>{status.ready ? status.mode === 'development' ? '本地捕获可用' : 'SMTP 已配置' : '未配置 / 不可用'}</span></div>
        {error && <div className="alert" role="alert">{error}</div>}
        {notice && <div className="notice" role="status">{notice}</div>}
        {status.unavailableReason && <p className="config-hint">{status.unavailableReason}</p>}
        {status.lastDeliveryFailure && <p className="alert">{status.lastDeliveryFailure}</p>}
        <fieldset disabled={busy || !status.canEdit} className="email-fieldset">
          <div className="email-switches">
            <label><input type="checkbox" checked={form.enabled} onChange={event => field('enabled', event.target.checked)} />启用验证码邮件</label>
            <label><input type="checkbox" checked={form.registrationEnabled} onChange={event => field('registrationEnabled', event.target.checked)} />开放新用户注册</label>
          </div>
          <div className="config-fields">
            <div className="config-field"><label htmlFor="mail-mode">邮件模式</label><select id="mail-mode" value={form.mode} onChange={event => field('mode', event.target.value as Form['mode'])}>
              {status.developmentAllowed && <option value="development">本地测试收件箱</option>}<option value="smtp">SMTP 真实邮件</option></select></div>
            <div className="config-field"><label htmlFor="mail-from-name">发件显示名称</label><input id="mail-from-name" maxLength={80} value={form.fromName} onChange={event => field('fromName', event.target.value)} /></div>
            {form.mode === 'smtp' && <>
              <div className="config-field"><label htmlFor="mail-host">SMTP 主机</label><input id="mail-host" placeholder="smtp.example.com" value={form.host} maxLength={254} onChange={event => field('host', event.target.value)} /></div>
              <div className="config-field"><label htmlFor="mail-port">端口</label><input id="mail-port" type="number" min={1} max={65535} value={form.port} onChange={event => field('port', Number(event.target.value))} /></div>
              <div className="config-field"><label htmlFor="mail-security">连接安全</label><select id="mail-security" value={form.security} onChange={event => field('security', event.target.value as Form['security'])}><option value="tls">TLS（通常 465）</option><option value="starttls">STARTTLS（通常 587）</option></select></div>
              <div className="config-field"><label htmlFor="mail-user">SMTP 账号</label><input id="mail-user" value={form.username} maxLength={254} autoComplete="off" onChange={event => field('username', event.target.value)} /></div>
              <div className="config-field"><label htmlFor="mail-from">发件邮箱</label><input id="mail-from" type="email" value={form.fromAddress} maxLength={254} onChange={event => field('fromAddress', event.target.value)} /></div>
              <div className="config-field"><label htmlFor="mail-password">SMTP 密码 / 授权码 <span className="status">{status.passwordConfigured ? '已保存' : '未设置'}</span></label><input id="mail-password" type="password" autoComplete="new-password" maxLength={4096} value={password} disabled={clearPassword} placeholder="留空保留已保存的密码" onChange={event => setPassword(event.target.value)} />
                {status.passwordConfigured && <label className="email-clear"><input type="checkbox" checked={clearPassword} onChange={event => { setClearPassword(event.target.checked); setPassword(''); }} />清除已保存密码</label>}</div>
            </>}
          </div>
        </fieldset>
        {form.mode === 'development' && <p className="config-hint">仅本地测试，不会发送真实邮件。用户申请验证码后，刷新下面的测试收件箱查看。</p>}
      </div>
      <div className="config-actions"><span>关闭邮件不会阻止已有用户使用密码登录</span><button className="button primary" disabled={busy || !status.canEdit} type="submit"><Save size={15} />{busy ? '处理中…' : '保存邮件配置'}</button></div>
    </form>
    <form className="mail-test-form" onSubmit={event => void test(event)}>
      <label htmlFor="mail-recipient">测试收件邮箱</label><input id="mail-recipient" type="email" required maxLength={254} value={recipient} onChange={event => setRecipient(event.target.value)} placeholder="填写你要接收测试邮件的邮箱" />
      <button className="button test-button" type="submit" disabled={busy || !status.canEdit}><Send size={14} />测试当前填写配置</button>
    </form>
    {status.developmentAllowed && status.mode === 'development' && status.enabled && <div className="config-section">
      <div className="config-section-head"><div><h2>本地测试收件箱</h2><p>仅管理员可见 · 验证码 10 分钟有效 · 重启后清空</p></div><button className="button test-button" disabled={loadingInbox} onClick={() => void refreshInbox()}><RefreshCw size={14} />刷新验证码</button></div>
      <div className="table-scroll"><table className="users-table"><thead><tr><th>邮箱</th><th>用途</th><th>验证码</th><th>有效至</th></tr></thead><tbody>
        {inbox.map(item => <tr key={item.id}><td>{item.recipient}</td><td>{item.purpose === 'register' ? '注册' : item.purpose === 'reset_password' ? '找回密码' : '邮件测试'}</td><td><code className="email-code">{item.code || '测试邮件'}</code></td><td>{date(item.expiresAt)}</td></tr>)}
      </tbody></table></div>{!inbox.length && <div className="empty-record">暂无有效邮件。请先在软件中申请验证码，再刷新此处。</div>}
    </div>}
  </section>;
}
