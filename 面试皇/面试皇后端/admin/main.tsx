import { FormEvent, useCallback, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Activity, ArrowLeft, ChevronLeft, ChevronRight, Clock3, Gift, LogOut, RefreshCw, RotateCcw, Save, Search, Settings2, ShieldCheck, Trash2, UsersRound, WalletCards } from 'lucide-react';
import './styles.css';
import { api, SESSION_EXPIRED_EVENT } from './api';
import { EmailSettingsPanel } from './EmailSettingsPanel';
import { BenefitsSettingsPanel } from './BenefitsSettingsPanel';
import type { Account, AccountUsage, InterviewSummary } from '../src/accountTypes';

interface User extends Omit<Account, 'openid'> {
  openidMasked: string;
  usage: AccountUsage;
  leaseStatus: 'reserved' | 'active' | null;
  lastMeteredAt: number | null;
  deadlineAt: number | null;
}
interface Order { id: string; minutes: number; amountFen: number; status: 'pending' | 'paid' | 'closed' | 'refunded'; refundStatus: 'pending' | 'success' | 'failed' | null; refundReason: string | null; refundRequestedBy: string | null; policyVersion: string | null; policyAcceptedAt: number | null; createdAt: number; paidAt: number | null }
interface Ledger { id: string; seconds: number; reference: string; createdAt: number }
interface Audit { orderId: string; userId: string; localStatus: string; providerStatus: string; detectedAt: number }
interface Operations { pendingOrders: number; pendingRefunds: number; auditFindings: number; lastReconcileAt: number | null; lastReconcileErrors: number; lastAuditAt: number | null }
interface AdminStatus { username: string; payConfigured: boolean; salesUnavailableReason: string | null; benefitsSupported?: boolean }
interface Page<T> { items: T[]; nextCursor: string | null }
interface ProviderStatus {
  llmBaseUrl: string; llmModel: string; visionModel: string; hasLlmKey: boolean;
  xfyunAppId: string; xfyunAccessKeyId: string; hasXfyunAccessKeySecret: boolean;
  llmConfigured: boolean; asrConfigured: boolean; canEdit: boolean; updatedAt: number | null;
}
interface ProviderTestResult { ok: boolean; message: string; latencyMs: number }
type ProviderForm = Pick<ProviderStatus, 'llmBaseUrl' | 'llmModel' | 'visionModel' | 'xfyunAppId' | 'xfyunAccessKeyId'>;

function date(value: number | null): string {
  return value ? new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).format(value) : '—';
}

function duration(seconds: number): string {
  const sign = seconds < 0 ? '−' : '';
  const abs = Math.abs(seconds);
  return `${sign}${Math.floor(abs / 60)} 分 ${abs % 60} 秒`;
}

function ledgerLabel(entry: Ledger): string {
  if (entry.reference.startsWith('benefit:redeem:')) return '兑换码入账';
  if (entry.reference.startsWith('benefit:invite:')) return entry.reference.endsWith(':inviter') ? '邀请好友奖励' : '接受邀请奖励';
  if (entry.reference.startsWith('dev-order:')) return '开发测试入账';
  if (entry.reference.startsWith('refund:reserve:')) return '退款时长预留';
  if (entry.reference.startsWith('refund:restore:')) return '退款失败返还';
  if (entry.reference.startsWith('order:')) return '购买入账';
  if (entry.reference.startsWith('lease:')) return '面试消耗';
  return entry.seconds >= 0 ? '时长增加' : '时长扣减';
}

function accountStatus(user: User): string {
  if (user.status === 'disabled') return '已停用';
  if (user.leaseStatus === 'reserved') return '准备中';
  if (user.leaseStatus === 'active') return user.deadlineAt && user.deadlineAt <= Date.now() ? '计时待确认' : '面试中';
  return '空闲';
}

function Login({ onSuccess }: { onSuccess: (status: AdminStatus) => void }) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true); setError('');
    try {
      await api('/admin/api/login', { method: 'POST', body: JSON.stringify({ username, password }) });
      onSuccess(await api<AdminStatus>('/admin/api/me'));
    } catch (cause) { setError(cause instanceof Error ? cause.message : '登录失败'); }
    finally { setBusy(false); }
  }

  return <div className="login-shell">
    <div className="login-brand"><span className="brand-mark"><ShieldCheck size={24} /></span><span>面试皇</span><small>管理后台</small></div>
    <main className="login-panel">
      <p className="eyebrow">ADMIN ACCESS</p>
      <h1>管理员登录</h1>
      <form onSubmit={(event) => void submit(event)}>
        <label htmlFor="username">管理员账号</label>
        <input id="username" autoComplete="username" value={username} onChange={(event) => setUsername(event.target.value)} required />
        <label htmlFor="password">密码</label>
        <input id="password" type="password" autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} required />
        {error && <p className="alert" role="alert">{error}</p>}
        <button className="button primary login-button" type="submit" disabled={busy}>{busy ? '正在验证…' : '登录'}</button>
      </form>
    </main>
  </div>;
}

function SecretEditor({ id, label, saved, value, onChange, remove, onRemove }: {
  id: string; label: string; saved: boolean; value: string; onChange: (value: string) => void;
  remove: boolean; onRemove: (value: boolean) => void;
}) {
  return <div className="config-field config-wide"><label htmlFor={id}>{label}<span className={`status ${saved && !remove ? 'active' : ''}`}>{remove ? '待移除' : saved ? '已保存' : '未设置'}</span></label>
    <div className="secret-input"><input id={id} type="password" autoComplete="new-password" value={value} disabled={remove} maxLength={4096} onChange={(event) => onChange(event.target.value)} placeholder={saved ? '留空保持原密钥' : '输入密钥'} />
      {saved && <button type="button" className={`icon-button ${remove ? 'selected' : ''}`} title={remove ? '撤销移除' : `移除${label}`} aria-label={remove ? `撤销移除${label}` : `移除${label}`} onClick={() => { onRemove(!remove); onChange(''); }}><Trash2 size={16} /></button>}</div>
  </div>;
}

function ProviderSettingsPanel() {
  const [status, setStatus] = useState<ProviderStatus | null>(null);
  const [form, setForm] = useState<ProviderForm | null>(null);
  const [llmKey, setLlmKey] = useState('');
  const [xfyunSecret, setXfyunSecret] = useState('');
  const [removeLlmKey, setRemoveLlmKey] = useState(false);
  const [removeXfyunSecret, setRemoveXfyunSecret] = useState(false);
  const [busy, setBusy] = useState(false);
  const [testBusy, setTestBusy] = useState<'llm' | 'asr' | null>(null);
  const [testResults, setTestResults] = useState<Partial<Record<'llm' | 'asr', ProviderTestResult>>>({});
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  useEffect(() => {
    let active = true;
    api<ProviderStatus>('/admin/api/provider-config').then((result) => {
      if (!active) return;
      setStatus(result);
      setForm({ llmBaseUrl: result.llmBaseUrl, llmModel: result.llmModel, visionModel: result.visionModel,
        xfyunAppId: result.xfyunAppId, xfyunAccessKeyId: result.xfyunAccessKeyId });
    }).catch((cause) => { if (active) setError(cause instanceof Error ? cause.message : '服务配置加载失败'); });
    return () => { active = false; };
  }, []);

  function field(name: keyof ProviderForm, value: string) {
    setForm((current) => current ? { ...current, [name]: value } : current);
    setTestResults((current) => ({ ...current, [name.startsWith('llm') || name === 'visionModel' ? 'llm' : 'asr']: undefined }));
    setNotice('');
  }

  async function test(kind: 'llm' | 'asr') {
    if (!form || testBusy || busy) return;
    setTestBusy(kind); setError('');
    setTestResults((current) => ({ ...current, [kind]: undefined }));
    try {
      const result = await api<ProviderTestResult>('/admin/api/provider-config/test', { method: 'POST',
        body: JSON.stringify({ kind, ...form, llmKey: removeLlmKey ? null : llmKey,
          xfyunAccessKeySecret: removeXfyunSecret ? null : xfyunSecret }) });
      setTestResults((current) => ({ ...current, [kind]: result }));
    } catch (cause) {
      setTestResults((current) => ({ ...current, [kind]: { ok: false,
        message: cause instanceof Error ? cause.message : '服务测试失败', latencyMs: 0 } }));
    } finally { setTestBusy(null); }
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!form || !status || busy || testBusy || !status.canEdit) return;
    if ((removeLlmKey || removeXfyunSecret) && !window.confirm('确定移除选中的服务密钥吗？')) return;
    setBusy(true); setError(''); setNotice('');
    try {
      const next = await api<ProviderStatus>('/admin/api/provider-config', { method: 'PUT',
        body: JSON.stringify({ ...form, llmKey: removeLlmKey ? null : llmKey,
          xfyunAccessKeySecret: removeXfyunSecret ? null : xfyunSecret }) });
      setStatus(next);
      setForm({ llmBaseUrl: next.llmBaseUrl, llmModel: next.llmModel, visionModel: next.visionModel,
        xfyunAppId: next.xfyunAppId, xfyunAccessKeyId: next.xfyunAccessKeyId });
      setLlmKey(''); setXfyunSecret(''); setRemoveLlmKey(false); setRemoveXfyunSecret(false);
      setTestResults({});
      setNotice('服务配置已保存，新的请求立即使用更新后的配置。');
    } catch (cause) { setError(cause instanceof Error ? cause.message : '服务配置保存失败'); }
    finally { setBusy(false); }
  }

  if (!form || !status) return <div className="loading-inline">{error || '正在加载服务配置…'}</div>;
  return <form className="provider-config" onSubmit={(event) => void save(event)}>
    {!status.canEdit && <div className="alert" role="alert">服务端尚未设置配置加密密钥，当前无法从后台保存 API 凭证。</div>}
    {error && <div className="alert" role="alert">{error}</div>}
    {notice && <div className="notice" role="status">{notice}</div>}
    <section className="config-section" aria-labelledby="llm-config-heading">
      <div className="config-section-head"><div><h2 id="llm-config-heading">问题回答模型</h2><p>平台模型、题目和复盘使用此配置</p></div><div className="config-section-tools"><span className={`status ${status.llmConfigured ? 'active' : ''}`}>{status.llmConfigured ? '配置完整' : '待配置'}</span><button type="button" className="button test-button" disabled={busy || Boolean(testBusy)} onClick={() => void test('llm')}><Activity size={15} />{testBusy === 'llm' ? '测试中…' : '测试连接'}</button></div></div>
      <div className="config-fields">
        <div className="config-field config-wide"><label htmlFor="provider-llm-url">API 地址</label><input id="provider-llm-url" type="url" value={form.llmBaseUrl} maxLength={500} onChange={(event) => field('llmBaseUrl', event.target.value)} placeholder="https://api.example.com/v1" /></div>
        <div className="config-field"><label htmlFor="provider-llm-model">模型名称</label><input id="provider-llm-model" value={form.llmModel} maxLength={100} onChange={(event) => field('llmModel', event.target.value)} placeholder="例如 deepseek-chat" /></div>
        <div className="config-field"><label htmlFor="provider-vision-model">视觉模型</label><input id="provider-vision-model" value={form.visionModel} maxLength={100} onChange={(event) => field('visionModel', event.target.value)} placeholder="留空沿用回答模型" /></div>
        <SecretEditor id="provider-llm-key" label="API Key" saved={status.hasLlmKey} value={llmKey} onChange={(value) => { setLlmKey(value); setTestResults((current) => ({ ...current, llm: undefined })); }} remove={removeLlmKey} onRemove={(value) => { setRemoveLlmKey(value); setTestResults((current) => ({ ...current, llm: undefined })); }} />
      </div>
      {testResults.llm && <p className={`test-result ${testResults.llm.ok ? 'success' : 'failed'}`} role="status">{testResults.llm.message}{testResults.llm.latencyMs > 0 && <span>{(testResults.llm.latencyMs / 1000).toFixed(1)} 秒</span>}</p>}
    </section>
    <section className="config-section" aria-labelledby="asr-config-heading">
      <div className="config-section-head"><div><h2 id="asr-config-heading">讯飞语音识别</h2><p>实时转写与分段补转写共用此配置</p></div><div className="config-section-tools"><span className={`status ${status.asrConfigured ? 'active' : ''}`}>{status.asrConfigured ? '配置完整' : '待配置'}</span><button type="button" className="button test-button" disabled={busy || Boolean(testBusy)} onClick={() => void test('asr')}><Activity size={15} />{testBusy === 'asr' ? '测试中…' : '测试连接'}</button></div></div>
      <div className="config-fields">
        <div className="config-field"><label htmlFor="provider-xfyun-app-id">AppID</label><input id="provider-xfyun-app-id" value={form.xfyunAppId} maxLength={100} onChange={(event) => field('xfyunAppId', event.target.value)} /></div>
        <div className="config-field"><label htmlFor="provider-xfyun-access-id">AccessKeyId</label><input id="provider-xfyun-access-id" value={form.xfyunAccessKeyId} maxLength={200} onChange={(event) => field('xfyunAccessKeyId', event.target.value)} /></div>
        <SecretEditor id="provider-xfyun-secret" label="AccessKeySecret" saved={status.hasXfyunAccessKeySecret} value={xfyunSecret} onChange={(value) => { setXfyunSecret(value); setTestResults((current) => ({ ...current, asr: undefined })); }} remove={removeXfyunSecret} onRemove={(value) => { setRemoveXfyunSecret(value); setTestResults((current) => ({ ...current, asr: undefined })); }} />
      </div>
      {testResults.asr && <p className={`test-result ${testResults.asr.ok ? 'success' : 'failed'}`} role="status">{testResults.asr.message}{testResults.asr.latencyMs > 0 && <span>{(testResults.asr.latencyMs / 1000).toFixed(1)} 秒</span>}</p>}
    </section>
    <div className="config-actions"><span>{status.updatedAt ? `上次保存：${date(status.updatedAt)}` : '尚未通过后台保存'} · 测试当前填写内容不会保存</span><button type="submit" className="button primary" disabled={busy || Boolean(testBusy) || !status.canEdit}><Save size={16} />{busy ? '正在保存…' : '保存服务配置'}</button></div>
  </form>;
}

const sections = {
  users: { title: '用户账户', subtitle: '账户余额与时长流水', label: 'ACCOUNTS', icon: UsersRound },
  services: { title: '服务配置', subtitle: '语音识别、问题回答与邮件服务', label: 'PROVIDERS', icon: Settings2 },
  benefits: { title: '福利与公告', subtitle: '发布账户公告、设置邀请奖励和生成兑换码', label: 'BENEFITS', icon: Gift },
};
type View = keyof typeof sections;

function App() {
  const [view, setView] = useState<View>('users');
  const [benefitsSupported, setBenefitsSupported] = useState(false);
  const [admin, setAdmin] = useState<string | null>(null);
  const [paymentAvailable, setPaymentAvailable] = useState(false);
  const [salesUnavailableReason, setSalesUnavailableReason] = useState<string | null>(null);
  const [checking, setChecking] = useState(true);
  const [searchInput, setSearchInput] = useState('');
  const [query, setQuery] = useState('');
  const [cursor, setCursor] = useState<string | null>(null);
  const [history, setHistory] = useState<(string | null)[]>([]);
  const [users, setUsers] = useState<Page<User>>({ items: [], nextCursor: null });
  const [selected, setSelected] = useState<User | null>(null);
  const [tab, setTab] = useState<'ledger' | 'orders' | 'interviews'>('ledger');
  const [detailCursor, setDetailCursor] = useState<string | null>(null);
  const [detailHistory, setDetailHistory] = useState<(string | null)[]>([]);
  const [ledger, setLedger] = useState<Page<Ledger>>({ items: [], nextCursor: null });
  const [orders, setOrders] = useState<Page<Order>>({ items: [], nextCursor: null });
  const [interviews, setInterviews] = useState<Page<InterviewSummary>>({ items: [], nextCursor: null });
  const [audits, setAudits] = useState<Audit[]>([]);
  const [operations, setOperations] = useState<Operations | null>(null);
  const [loadingUsers, setLoadingUsers] = useState(false);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [refundOrderId, setRefundOrderId] = useState<string | null>(null);
  const [refundReason, setRefundReason] = useState('');
  const [refundBusy, setRefundBusy] = useState(false);
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    const onExpired = () => { setAdmin(null); setSelected(null); setError(''); };
    window.addEventListener(SESSION_EXPIRED_EVENT, onExpired);
    return () => window.removeEventListener(SESSION_EXPIRED_EVENT, onExpired);
  }, []);

  useEffect(() => {
    api<AdminStatus>('/admin/api/me').then((result) => {
      setAdmin(result.username); setPaymentAvailable(result.payConfigured);
      setBenefitsSupported(result.benefitsSupported === true);
      setSalesUnavailableReason(result.salesUnavailableReason);
    }).catch(() => undefined).finally(() => setChecking(false));
  }, []);

  const refresh = useCallback(() => setRevision((value) => value + 1), []);

  useEffect(() => {
    if (!admin) return;
    let active = true;
    setLoadingUsers(true);
    const params = new URLSearchParams({ limit: '20' });
    if (query) params.set('q', query);
    if (cursor) params.set('cursor', cursor);
    api<Page<User>>(`/admin/api/users?${params}`).then((result) => {
      if (!active) return;
      setUsers(result);
      setSelected((current) => current ? result.items.find((user) => user.id === current.id) ?? current : null);
      setError('');
    }).catch((cause) => { if (active) setError(cause instanceof Error ? cause.message : '用户列表加载失败'); })
      .finally(() => { if (active) setLoadingUsers(false); });
    return () => { active = false; };
  }, [admin, cursor, query, revision]);

  useEffect(() => {
    if (!admin) return;
    let active = true;
    Promise.all([api<{ items: Audit[] }>('/admin/api/audits'), api<Operations>('/admin/api/operations')])
      .then(([findings, status]) => { if (active) { setAudits(findings.items); setOperations(status); } })
      .catch(() => undefined);
    return () => { active = false; };
  }, [admin, revision]);

  useEffect(() => {
    if (!admin || !selected) return;
    let active = true;
    setLoadingDetail(true);
    const params = new URLSearchParams({ limit: '12' });
    if (detailCursor) params.set('cursor', detailCursor);
    const path = `/admin/api/users/${selected.id}/${tab}?${params}`;
    api<Page<Ledger> & Page<Order> & Page<InterviewSummary>>(path).then((result) => {
      if (!active) return;
      if (tab === 'ledger') setLedger(result); else if (tab === 'interviews') setInterviews(result); else setOrders(result);
      setError('');
    }).catch((cause) => { if (active) setError(cause instanceof Error ? cause.message : '详情加载失败'); })
      .finally(() => { if (active) setLoadingDetail(false); });
    return () => { active = false; };
  }, [admin, selected?.id, tab, detailCursor, revision]);

  function choose(user: User) { setSelected(user); setTab('ledger'); setDetailCursor(null); setDetailHistory([]); }
  function changeTab(value: 'ledger' | 'orders' | 'interviews') { setTab(value); setDetailCursor(null); setDetailHistory([]); }
  function submitSearch(event: FormEvent) { event.preventDefault(); setQuery(searchInput.trim()); setCursor(null); setHistory([]); setSelected(null); }

  async function logout() {
    try { await api('/admin/api/logout', { method: 'POST' }); }
    finally { setAdmin(null); setSelected(null); }
  }

  async function requestRefund(order: Order) {
    if (refundBusy || refundReason.trim().length < 2) return;
    setRefundBusy(true); setError(''); setNotice('');
    try {
      const result = await api<{ refund: { status: 'pending' | 'success' | 'failed' } }>(
        `/admin/api/orders/${order.id}/refund`, { method: 'POST', body: JSON.stringify({ reason: refundReason.trim() }) });
      setNotice(result.refund.status === 'success' ? '退款已完成，套餐时长已扣除。'
        : result.refund.status === 'failed' ? '微信未完成退款，预留时长已恢复。'
          : '退款请求处理中，套餐时长已预留。请等待微信确认。');
      setRefundOrderId(null); setRefundReason(''); refresh();
    } catch (cause) { setError(cause instanceof Error ? cause.message : '退款申请失败'); }
    finally { setRefundBusy(false); }
  }

  if (checking) return <div className="loading-screen">正在加载管理后台…</div>;
  if (!admin) return <Login onSuccess={(status) => {
    setAdmin(status.username); setPaymentAvailable(status.payConfigured);
    setBenefitsSupported(status.benefitsSupported === true); setView('users');
    setSalesUnavailableReason(status.salesUnavailableReason);
  }} />;

  const details = tab === 'ledger' ? ledger : tab === 'interviews' ? interviews : orders;
  return <div className="app-shell">
    <header className="app-header">
      <div className="header-brand"><span className="brand-mark"><ShieldCheck size={19} /></span><strong>面试皇</strong><span className="header-divider" /><span>管理后台</span></div>
      <div className="header-actions"><span className="admin-name">{admin}</span><button className="icon-button" title="退出登录" aria-label="退出登录" onClick={() => void logout()}><LogOut size={18} /></button></div>
    </header>
    <main className="main-content">
      <nav className="admin-nav" aria-label="管理页面">
        {(Object.keys(sections) as View[]).map(key => {
          if (key === 'benefits' && !benefitsSupported) return null;
          const { title, icon: Icon } = sections[key];
          return <button type="button" key={key} className={view === key ? 'active' : ''} aria-current={view === key ? 'page' : undefined} onClick={() => setView(key)}><Icon size={16} />{title}</button>;
        })}
      </nav>
      <div className="page-heading"><div><p className="eyebrow">{sections[view].label}</p><h1>{sections[view].title}</h1><p className="page-subtitle">{sections[view].subtitle}</p></div>{view === 'users' && <button className="icon-button refresh-button" title="刷新数据" aria-label="刷新数据" onClick={refresh}><RefreshCw size={18} /></button>}</div>
      {view === 'users' ? <>
      {error && <div className="alert" role="alert">{error}</div>}
      {paymentAvailable && salesUnavailableReason && <div className="alert" role="status">
        暂停新购买：{salesUnavailableReason}。已有订单仍会继续查单和对账。
      </div>}
      {notice && <div className="notice" role="status">{notice}</div>}
      {paymentAvailable && operations && <div className="operations-strip" aria-label="支付运行状态"><span>待支付 <strong>{operations.pendingOrders}</strong></span><span>待退款 <strong>{operations.pendingRefunds}</strong></span><span>对账异常 <strong>{operations.auditFindings}</strong></span><span>查单失败 <strong>{operations.lastReconcileErrors}</strong></span><span>最近查单尝试 <strong>{date(operations.lastReconcileAt)}</strong></span><span>最近完整巡检 <strong>{date(operations.lastAuditAt)}</strong></span></div>}
      {audits.length > 0 && <section className="audit-alert" aria-label="支付对账异常"><div><Activity size={17} /><strong>支付对账异常</strong><span>最近 {audits.length} 笔，需人工核查</span></div><ul>{audits.slice(0, 5).map((item) => <li key={item.orderId}><span>{item.orderId}</span><small>本地 {item.localStatus} / 微信 {item.providerStatus} · {date(item.detectedAt)}</small><button type="button" onClick={() => { setSearchInput(item.userId); setQuery(item.userId); setCursor(null); setHistory([]); setSelected(null); }}>查看用户</button></li>)}</ul></section>}
      <div className={`content-grid ${selected ? 'has-selection' : ''}`}>
        <section className="users-section" aria-label="用户列表">
          <div className="section-toolbar"><div className="section-title"><UsersRound size={18} /><h2>用户</h2><span className="count">本页 {users.items.length}</span></div>
            <form className="search" onSubmit={submitSearch}><Search size={17} /><input aria-label="搜索邮箱、昵称或用户 ID" placeholder="搜索邮箱、昵称或用户 ID" maxLength={254} value={searchInput} onChange={(event) => setSearchInput(event.target.value)} /><button type="submit" title="搜索" aria-label="搜索"><ChevronRight size={17} /></button></form>
          </div>
          <div className="table-scroll"><table className="users-table"><thead><tr><th>用户 / 邮箱</th><th>剩余时长</th><th>累计购买 / 使用</th><th>面试次数</th><th>状态</th><th>注册 / 最近登录</th><th aria-label="查看详情" /></tr></thead><tbody>
            {users.items.map((user) => <tr key={user.id} className={selected?.id === user.id ? 'selected' : ''} onClick={() => choose(user)}><td><strong>{user.nickname}</strong><small>{user.email || '未绑定邮箱'}</small><small>{user.id.slice(0, 8)} · {user.email ? '邮箱已验证' : user.openidMasked}</small></td><td className="balance"><WalletCards size={15} />{duration(user.balanceSeconds)}</td><td>{duration(user.usage.purchasedSeconds)}<br /><small>已使用 {duration(user.usage.usedSeconds)}</small></td><td>{user.usage.interviewCountComplete ? '' : '已记录 '}{user.usage.interviewCount} 次</td><td><span className={`status ${user.leaseStatus === 'active' ? 'active' : user.leaseStatus === 'reserved' ? 'reserved' : ''}`}>{accountStatus(user)}</span></td><td>{date(user.createdAt)}<br /><small>{date(user.lastLoginAt)}</small></td><td><button className="icon-button" aria-label={'查看 ' + user.nickname + ' 的详情'} onClick={event => { event.stopPropagation(); choose(user); }}><ChevronRight size={16} /></button></td></tr>)}
          </tbody></table></div>
          {!loadingUsers && !users.items.length && <div className="empty-state"><UsersRound size={28} /><strong>暂无用户</strong><span>{query ? '没有符合条件的账户' : '用户注册后会显示在这里'}</span></div>}
          {loadingUsers && <div className="loading-inline">正在读取用户…</div>}
          <div className="pagination"><span>第 {history.length + 1} 页</span><div><button className="icon-button" title="上一页" aria-label="上一页" disabled={!history.length} onClick={() => { setCursor(history.at(-1) ?? null); setHistory(history.slice(0, -1)); }}><ChevronLeft size={18} /></button><button className="icon-button" title="下一页" aria-label="下一页" disabled={!users.nextCursor} onClick={() => { setHistory([...history, cursor]); setCursor(users.nextCursor); }}><ChevronRight size={18} /></button></div></div>
        </section>
        {selected && <section className="detail-section" aria-label="用户详情">
          <div className="detail-top"><button className="icon-button mobile-back" title="返回用户列表" aria-label="返回用户列表" onClick={() => setSelected(null)}><ArrowLeft size={18} /></button><span className="detail-label">账户详情</span><strong>{selected.id.slice(0, 8)}</strong></div>
          <div className="detail-balance"><span>可用面试时长</span><strong>{duration(selected.balanceSeconds)}</strong><div className="detail-meta"><span className={`status ${selected.leaseStatus === 'active' ? 'active' : selected.leaseStatus === 'reserved' ? 'reserved' : ''}`}>{accountStatus(selected)}</span><span>注册于 {date(selected.createdAt)}</span></div>{selected.leaseStatus === 'active' && <small>最近计量：{date(selected.lastMeteredAt)}。余额在下次计量后更新。</small>}</div>
          <div className="identity-row"><span>用户 ID</span><code>{selected.id}</code></div>
          <div className="identity-row"><span>昵称</span><strong>{selected.nickname}</strong></div>
          <div className="identity-row"><span>邮箱</span><span>{selected.email || '未绑定邮箱'}{selected.emailVerified ? ' · 已验证' : ''}</span></div>
          <div className="identity-row"><span>最近登录</span><span>{date(selected.lastLoginAt)}</span></div>
          {selected.openidMasked && <div className="identity-row"><span>微信 OpenID</span><code>{selected.openidMasked}</code></div>}
          <div className="usage-grid"><div><span>累计购买</span><strong>{duration(selected.usage.purchasedSeconds)}</strong></div><div><span>已使用</span><strong>{duration(selected.usage.usedSeconds)}</strong></div><div><span>已退款</span><strong>{duration(selected.usage.refundedSeconds)}</strong></div><div><span>退款处理中</span><strong>{duration(selected.usage.refundPendingSeconds)}</strong></div><div><span>面试次数</span><strong>{selected.usage.interviewCount} 次</strong></div></div>
          <p className="usage-note">统计截至服务端最近结算；测试入账不计入购买。{!selected.usage.interviewCountComplete && '部分历史未记录，次数仅统计可确认的面试。'}</p>
          <div className="detail-tabs" role="tablist"><button role="tab" aria-selected={tab === 'ledger'} className={tab === 'ledger' ? 'active' : ''} onClick={() => changeTab('ledger')}><Activity size={16} />时长流水</button><button role="tab" aria-selected={tab === 'orders'} className={tab === 'orders' ? 'active' : ''} onClick={() => changeTab('orders')}><Clock3 size={16} />购买订单</button><button role="tab" aria-selected={tab === 'interviews'} className={tab === 'interviews' ? 'active' : ''} onClick={() => changeTab('interviews')}>面试计费</button></div>
          {loadingDetail ? <div className="loading-inline">正在读取记录…</div> : tab === 'ledger' ? <div className="record-list">{ledger.items.map((item) => <div className="record" key={item.id}><div><strong>{ledgerLabel(item)}</strong><small>{item.reference}</small></div><div className="record-end"><strong className={item.seconds > 0 ? 'positive' : 'negative'}>{item.seconds > 0 ? '+' : ''}{duration(item.seconds)}</strong><small>{date(item.createdAt)}</small></div></div>)}{!ledger.items.length && <div className="empty-record">暂无时长记录</div>}</div>
            : tab === 'interviews' ? <div className="record-list">{interviews.items.map(item => <div className="record" key={item.id}><div><strong>{item.status === 'active' ? '面试进行中' : item.status === 'reserved' ? '准备中（不扣费）' : '已结束'}</strong><small>{item.id}</small><small>预留：{item.createdAt === null ? '历史未记录' : date(item.createdAt)}</small><small>激活：{item.activatedAt === null ? item.historicalIncomplete ? '历史未记录' : '未激活' : date(item.activatedAt)}</small><small>结束：{item.endedAt === null ? item.historicalIncomplete ? '历史未记录' : '—' : date(item.endedAt)}</small></div><div className="record-end"><strong>{duration(item.consumedSeconds)}</strong><small>{({ completed: '正常结束', expired: '租约到期', balance_exhausted: '余额用完', cancelled: '准备取消', reservation_expired: '准备超时', logout: '退出账户', password_reset: '密码已重置', account_disabled: '账户停用' } as Record<string, string>)[item.closeReason || ''] || '历史原因未记录'}</small></div></div>)}{!interviews.items.length && <div className="empty-record">暂无面试计费记录</div>}</div>
            : <div className="record-list">{orders.items.map((order) => <div className="record" key={order.id}><div><strong>{order.minutes} 分钟套餐</strong><small>{order.id}</small>{order.policyVersion && <small>购买条款 {order.policyVersion} · 确认于 {date(order.policyAcceptedAt)}</small>}{order.refundReason && <small>退款原因：{order.refundReason}</small>}{order.refundRequestedBy && <small>操作人：{order.refundRequestedBy}</small>}</div><div className="record-end"><strong>¥{(order.amountFen / 100).toFixed(2)} · {order.status === 'refunded' ? '已退款' : order.refundStatus === 'pending' ? '退款处理中' : order.refundStatus === 'failed' ? '退款失败' : order.status === 'paid' ? '已支付' : order.status === 'pending' ? '待支付' : '已关闭'}</strong><small>{date(order.createdAt)}</small>{paymentAvailable && order.status === 'paid' && order.refundStatus !== 'pending' &&
              <button type="button" className="refund-action" disabled={selected.balanceSeconds < order.minutes * 60 || selected.leaseStatus !== null} title={selected.balanceSeconds < order.minutes * 60 ? '剩余时长不足，无法整笔退款' : selected.leaseStatus ? '面试结束后才能退款' : '申请整笔退款'} onClick={() => { setRefundOrderId(order.id); setRefundReason(''); setNotice(''); }}><RotateCcw size={13} />退款</button>}</div>
              {refundOrderId === order.id && <form className="refund-form" onSubmit={(event) => { event.preventDefault(); void requestRefund(order); }}><label htmlFor="refund-reason">退款原因</label><input id="refund-reason" value={refundReason} maxLength={200} minLength={2} required onChange={(event) => setRefundReason(event.target.value)} placeholder="填写退款原因" /><span>将预留 {order.minutes} 分钟，微信确认后退还 ¥{(order.amountFen / 100).toFixed(2)}。</span><div><button type="button" className="button" disabled={refundBusy} onClick={() => setRefundOrderId(null)}>取消</button><button type="submit" className="button primary" disabled={refundBusy || refundReason.trim().length < 2}>{refundBusy ? '正在提交…' : '确认退款'}</button></div></form>}
            </div>)}{!orders.items.length && <div className="empty-record">暂无订单</div>}</div>}
          <div className="pagination"><span>第 {detailHistory.length + 1} 页</span><div><button className="icon-button" title="上一页" aria-label="上一页" disabled={!detailHistory.length} onClick={() => { setDetailCursor(detailHistory.at(-1) ?? null); setDetailHistory(detailHistory.slice(0, -1)); }}><ChevronLeft size={18} /></button><button className="icon-button" title="下一页" aria-label="下一页" disabled={!details.nextCursor} onClick={() => { setDetailHistory([...detailHistory, detailCursor]); setDetailCursor(details.nextCursor); }}><ChevronRight size={18} /></button></div></div>
        </section>}
      </div>
      </> : view === 'benefits' && benefitsSupported ? <BenefitsSettingsPanel /> : <><ProviderSettingsPanel /><EmailSettingsPanel /></>}
    </main>
  </div>;
}

createRoot(document.getElementById('root')!).render(<App />);
