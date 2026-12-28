import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Eye, EyeOff, Mail } from 'lucide-react';
import type { AccountStatus, AuthCapabilities, AuthActionResult } from '../../shared/contracts';
import { errorMessage } from '../state';

type Mode = 'login' | 'register' | 'reset';
export function EmailAuthPanel({ capabilities, onAuthenticated }: {
  capabilities: AuthCapabilities; onAuthenticated: (account: AccountStatus) => Promise<void>;
}) {
  const [mode, setMode] = useState<Mode>('login');
  const [email, setEmail] = useState('');
  const [nickname, setNickname] = useState('');
  const [password, setPassword] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [code, setCode] = useState('');
  const [challengeId, setChallengeId] = useState('');
  const [visible, setVisible] = useState(false);
  const [busy, setBusy] = useState(false);
  const [codeBusy, setCodeBusy] = useState(false);
  const [retryAt, setRetryAt] = useState(0);
  const [clock, setClock] = useState(Date.now());
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const operation = useRef(0);
  useEffect(() => () => { operation.current++; }, []);
  useEffect(() => {
    if (retryAt <= Date.now()) return;
    const timer = window.setInterval(() => setClock(Date.now()), 500);
    return () => window.clearInterval(timer);
  }, [retryAt]);
  const seconds = Math.max(0, Math.ceil((retryAt - clock) / 1000));
  const canSend = mode === 'register' ? capabilities.emailRegister : capabilities.emailPasswordReset;

  function changeMode(next: Mode) {
    operation.current++; setMode(next); setPassword(''); setConfirmation(''); setCode('');
    setChallengeId(''); setVisible(false); setError(''); setNotice(''); setRetryAt(0);
  }
  function changeEmail(next: string) {
    operation.current++; setEmail(next); setCode(''); setChallengeId(''); setRetryAt(0); setError(''); setNotice('');
  }
  function failure<T>(result: AuthActionResult<T>): result is Extract<AuthActionResult<T>, { ok: false }> {
    if (result.ok) return false;
    setError(result.error.message);
    if (result.error.retryAfterSeconds && codeBusy) {
      setClock(Date.now()); setRetryAt(Date.now() + result.error.retryAfterSeconds * 1000);
    }
    return true;
  }

  async function sendCode() {
    if (busy || codeBusy || seconds > 0 || !canSend) return;
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) { setError('请先填写有效邮箱'); return; }
    const current = ++operation.current;
    setCodeBusy(true); setError(''); setNotice('');
    try {
      const result = await window.coach.requestEmailCode({ email: email.trim(), purpose: mode === 'register' ? 'register' : 'reset_password' });
      if (current !== operation.current) return;
      if (!result.ok) {
        setError(result.error.message);
        if (result.error.retryAfterSeconds) { setClock(Date.now()); setRetryAt(Date.now() + result.error.retryAfterSeconds * 1000); }
        return;
      }
      setChallengeId(result.data.challengeId); setCode('');
      setClock(Date.now()); setRetryAt(Date.now() + result.data.retryAfterSeconds * 1000);
      setNotice(capabilities.emailDeliveryMode === 'development' ? '本地测试验证码请在管理员“服务配置 → 本地测试收件箱”查看。' : result.data.message);
    } catch (cause) { if (current === operation.current) setError(errorMessage(cause)); }
    finally { if (current === operation.current) setCodeBusy(false); }
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || codeBusy) return;
    const length = [...password].length;
    if (length < 10 || length > 128 || !password.trim()) { setError('密码应为 10～128 个字符，不能全部为空白'); return; }
    if (mode !== 'login' && password !== confirmation) { setError('两次输入的密码不一致'); return; }
    if (mode !== 'login' && (!challengeId || !/^\d{6}$/.test(code))) { setError('请获取验证码并输入 6 位数字'); return; }
    const current = ++operation.current;
    setBusy(true); setError(''); setNotice('');
    try {
      if (mode === 'reset') {
        const result = await window.coach.resetEmailPassword({ email: email.trim(), challengeId, code, newPassword: password });
        if (current !== operation.current || failure(result)) return;
        changeMode('login'); setNotice('密码已重置，请使用新密码登录。');
      } else {
        const result = mode === 'register'
          ? await window.coach.registerEmailAccount({ email: email.trim(), password, challengeId, code, nickname: nickname.trim() || undefined })
          : await window.coach.loginEmailAccount({ email: email.trim(), password });
        if (current !== operation.current || failure(result)) return;
        setPassword(''); setConfirmation(''); setCode('');
        await onAuthenticated(result.data);
      }
    } catch (cause) { if (current === operation.current) setError(errorMessage(cause)); }
    finally { setBusy(false); }
  }

  return <section className="email-auth-panel panel">
    <div className="email-auth-heading"><span className="email-auth-icon"><Mail size={22} /></span><div><h2>{mode === 'reset' ? '找回密码' : '欢迎使用面试皇'}</h2><p>登录账户，管理你的面试时长</p></div></div>
    {mode !== 'reset' && <div className="email-auth-tabs" role="tablist" aria-label="邮箱账户">
      <button type="button" role="tab" aria-selected={mode === 'login'} className={mode === 'login' ? 'active' : ''} disabled={busy || codeBusy} onClick={() => changeMode('login')}>邮箱登录</button>
      <button type="button" role="tab" aria-selected={mode === 'register'} className={mode === 'register' ? 'active' : ''} disabled={busy || codeBusy || !capabilities.emailRegister} onClick={() => changeMode('register')}>注册账号</button>
    </div>}
    <form className="email-auth-form" onSubmit={event => void submit(event)}>
      <label htmlFor="account-email">邮箱</label><input id="account-email" type="email" autoComplete="username" required maxLength={254} disabled={busy || codeBusy} value={email} onChange={event => changeEmail(event.target.value)} placeholder="你的邮箱地址" />
      {mode !== 'login' && <>
        <label htmlFor="account-code">邮箱验证码</label><div className="email-code-field"><input id="account-code" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" maxLength={6} required disabled={busy} value={code} onChange={event => setCode(event.target.value.replace(/\D/g, ''))} placeholder="6 位验证码" />
          <button type="button" className="button secondary" disabled={busy || codeBusy || seconds > 0 || !canSend} onClick={() => void sendCode()}>{codeBusy ? '申请中…' : seconds ? seconds + ' 秒后重试' : '获取验证码'}</button></div>
      </>}
      {mode === 'register' && <><label htmlFor="account-nickname">昵称 <small>选填</small></label><input id="account-nickname" autoComplete="nickname" maxLength={40} disabled={busy} value={nickname} onChange={event => setNickname(event.target.value)} placeholder="怎么称呼你" /></>}
      <label htmlFor="account-password">{mode === 'reset' ? '新密码' : '密码'}</label><div className="email-password-field"><input id="account-password" type={visible ? 'text' : 'password'} autoComplete={mode === 'login' ? 'current-password' : 'new-password'} required maxLength={256} disabled={busy} value={password} onChange={event => setPassword(event.target.value)} placeholder="10～128 个字符" />
        <button type="button" className="button ghost icon-only" aria-label={visible ? '隐藏密码' : '显示密码'} onClick={() => setVisible(value => !value)}>{visible ? <EyeOff size={17} /> : <Eye size={17} />}</button></div>
      {mode !== 'login' && <><label htmlFor="account-confirm">确认密码</label><input id="account-confirm" type={visible ? 'text' : 'password'} autoComplete="new-password" required maxLength={256} disabled={busy} value={confirmation} onChange={event => setConfirmation(event.target.value)} /></>}
      {error && <div className="callout error" role="alert">{error}</div>}
      {notice && <div className="callout" role="status">{notice}</div>}
      <button className="button primary email-auth-submit" type="submit" disabled={busy || codeBusy || (mode === 'login' ? !capabilities.emailLogin : !canSend)}>{busy ? '处理中…' : mode === 'register' ? '注册并登录' : mode === 'reset' ? '重置密码' : '登录'}</button>
      <div className="email-auth-links">{mode === 'reset' ? <button className="button text-button" type="button" disabled={busy || codeBusy} onClick={() => changeMode('login')}>返回邮箱登录</button> :
        <button className="button text-button" type="button" disabled={busy || codeBusy || !capabilities.emailPasswordReset} onClick={() => changeMode('reset')}>忘记密码</button>}</div>
    </form>
    {!capabilities.emailRegister && <p className="email-auth-help">邮箱注册暂未开放；已有账号仍可使用密码登录。</p>}
    {!capabilities.emailPasswordReset && <p className="email-auth-help">找回密码暂不可用，请联系管理员配置邮件服务。</p>}
    {capabilities.emailDeliveryMode === 'development' && <p className="email-auth-help">当前为本地测试模式，验证码不会发送到真实邮箱。</p>}
  </section>;
}
