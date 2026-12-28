import { useEffect, useRef, useState } from 'react';
import { ExternalLink, LogOut, RefreshCw, ScanLine, WalletCards, X } from 'lucide-react';
import type { AccountStatus, AuthCapabilities, BillingOrderSummary, BillingPlan, PurchasePolicy } from '../../shared/contracts';
import { errorMessage, formatDate, useCoachStore } from '../state';
import { PageHeading, Spinner } from '../ui';
import { EmailAuthPanel } from './EmailAuthPanel';
import { BenefitsPanel } from './BenefitsPanel';

interface Payment { orderId: string; qrDataUrl: string; minutes: number; amountFen: number }

export function AccountView() {
  const [status, setStatus] = useState<AccountStatus | null>(useCoachStore.getState().account);
  const [plans, setPlans] = useState<BillingPlan[]>([]);
  const [purchasePolicy, setPurchasePolicy] = useState<PurchasePolicy | null>(null);
  const [selectedPlan, setSelectedPlan] = useState<BillingPlan | null>(null);
  const [policyAccepted, setPolicyAccepted] = useState(false);
  const [loginAvailable, setLoginAvailable] = useState(false);
  const [auth, setAuth] = useState<AuthCapabilities | null>(null);
  const refreshVersion = useRef(0);
  const [payAvailable, setPayAvailable] = useState(false);
  const [salesUnavailableReason, setSalesUnavailableReason] = useState<string | null>(null);
  const [devAuth, setDevAuth] = useState(false);
  const [devName, setDevName] = useState('tester-1');
  const [deviceId, setDeviceId] = useState<string | null>(null);
  const [payment, setPayment] = useState<Payment | null>(null);
  const [orders, setOrders] = useState<BillingOrderSummary[]>([]);
  const [nextOrdersCursor, setNextOrdersCursor] = useState<string | null>(null);
  const [ordersBusy, setOrdersBusy] = useState(false);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const notify = useCoachStore((state) => state.notify);
  const setAccount = useCoachStore((state) => state.setAccount);
  const replaceWorkspace = useCoachStore((state) => state.replaceAccountWorkspace);

  async function refresh() {
    const version = ++refreshVersion.current;
    setLoading(true);
    try {
      const [account, catalog] = await Promise.all([window.coach.getAccountStatus(), window.coach.getBillingPlans()]);
      const bootstrap = await window.coach.getBootstrap();
      if (version !== refreshVersion.current) return;
      if (bootstrap.accountId !== undefined && bootstrap.accountId !== (account.account?.id ?? null)) throw new Error('账号状态已变化，请刷新');
      const page = account.account ? await window.coach.listBillingOrders() : { items: [], nextCursor: null };
      if (version !== refreshVersion.current) return;
      setStatus(account);
      replaceWorkspace(account, bootstrap);
      setPlans(catalog.plans);
      setSelectedPlan((current) => current ? catalog.plans.find((plan) => plan.id === current.id) ?? null : null);
      setPolicyAccepted(false);
      setPurchasePolicy(catalog.purchasePolicy);
      setAuth(catalog.auth ?? null);
      setLoginAvailable(catalog.auth?.wechatLogin ?? catalog.loginConfigured);
      setPayAvailable(catalog.salesAvailable && Boolean(catalog.purchasePolicy));
      setSalesUnavailableReason(catalog.salesUnavailableReason ?? (!catalog.purchasePolicy && !catalog.devAuth ? '购买条款尚未配置' : null));
      setDevAuth(catalog.auth?.devLogin ?? catalog.devAuth);
      setOrders(page.items);
      setNextOrdersCursor(page.nextCursor);
      setError(null);
    } catch (cause) { if (version === refreshVersion.current) setError(errorMessage(cause)); }
    finally { if (version === refreshVersion.current) setLoading(false); }
  }

  useEffect(() => { void refresh(); return () => { refreshVersion.current++; }; }, []);

  async function authenticated(account: AccountStatus) {
    const bootstrap = await window.coach.getBootstrap();
    if (bootstrap.accountId !== undefined && bootstrap.accountId !== account.account?.id) throw new Error('账号状态已变化，请重新登录');
    replaceWorkspace(account, bootstrap);
    notify('登录成功');
  }

  useEffect(() => {
    if (!deviceId) return;
    let active = true;
    const timer = window.setInterval(async () => {
      try {
        const result = await window.coach.pollWechatLogin(deviceId);
        if (!active || result.status === 'pending') return;
        setDeviceId(null);
        if (result.status === 'complete') { notify('微信登录成功'); void refresh(); }
        else setError('登录二维码已过期，请重新扫码');
      } catch (cause) { if (active) { setDeviceId(null); setError(errorMessage(cause)); } }
    }, 2500);
    return () => { active = false; window.clearInterval(timer); };
  }, [deviceId]);

  useEffect(() => {
    if (!payment) return;
    let active = true;
    const timer = window.setInterval(async () => {
      try {
        const result = await window.coach.getBillingOrderStatus(payment.orderId);
        if (!active || result.order.status === 'pending') return;
        setPayment(null);
        if (result.order.status === 'paid') { notify(`${result.order.minutes} 分钟已到账`); void refresh(); }
        else { notify(result.order.status === 'refunded' ? '该订单已退款' : '订单已关闭，请重新购买', true); void refresh(); }
      } catch (cause) { if (active) setError(errorMessage(cause)); }
    }, 3000);
    return () => { active = false; window.clearInterval(timer); };
  }, [payment?.orderId]);

  async function login() {
    setBusy(true); setError(null);
    try { setDeviceId((await window.coach.beginWechatLogin()).deviceId); }
    catch (cause) { setError(errorMessage(cause)); }
    finally { setBusy(false); }
  }

  async function devLogin() {
    setBusy(true); setError(null);
    try { await authenticated(await window.coach.loginDevAccount(devName.trim())); }
    catch (cause) { setError(errorMessage(cause)); }
    finally { setBusy(false); }
  }

  async function devCredit(minutes: number) {
    setBusy(true); setError(null);
    try { setAccount(await window.coach.creditDevMinutes(minutes)); await refresh(); notify(`测试时长 ${minutes} 分钟已入账`); }
    catch (cause) { setError(errorMessage(cause)); }
    finally { setBusy(false); }
  }

  async function logout() {
    if (useCoachStore.getState().liveSessionId) {
      if (!window.confirm('结束当前面试并退出登录？正在进行的面试将先保存和结算。')) return;
    }
    setBusy(true);
    try {
      await useCoachStore.getState().endInterviewForLogout?.();
      await window.coach.logoutAccount();
      setPayment(null); setOrders([]); setNextOrdersCursor(null);
    }
    catch (cause) { setError(errorMessage(cause)); }
    finally { setBusy(false); }
  }

  async function importOldData() {
    if (!window.confirm('确认旧版本保存在本机的简历、录音、设置和个人密钥属于你，并导入当前账号？原文件会保留。')) return;
    setBusy(true); setError(null);
    try { useCoachStore.getState().setBootstrap(await window.coach.importLegacyProfile()); await refresh(); notify('旧资料已导入，原文件仍保留'); }
    catch (cause) { setError(errorMessage(cause)); }
    finally { setBusy(false); }
  }

  async function buy() {
    if (!selectedPlan || !purchasePolicy || !policyAccepted) return;
    setBusy(true); setError(null);
    try {
      setPayment(await window.coach.createBillingOrder({ planId: selectedPlan.id,
        expectedMinutes: selectedPlan.minutes, expectedAmountFen: selectedPlan.amountFen,
        acceptedPolicyVersion: purchasePolicy.version, acceptedPolicyDigest: purchasePolicy.digest }));
      setSelectedPlan(null); setPolicyAccepted(false); void refresh();
    } catch (cause) { const message = errorMessage(cause); setPolicyAccepted(false); await refresh(); setError(message); }
    finally { setBusy(false); }
  }

  async function openPolicy(kind: 'terms' | 'privacy' | 'refund') {
    if (!purchasePolicy) return;
    try { await window.coach.openPurchasePolicy(kind, purchasePolicy.digest); }
    catch (cause) { const message = errorMessage(cause); await refresh(); setError(message); }
  }

  async function resumePayment(order: BillingOrderSummary) {
    setBusy(true); setError(null);
    try {
      const { qrDataUrl } = await window.coach.getBillingOrderQr(order.id);
      setPayment({ orderId: order.id, qrDataUrl, minutes: order.minutes, amountFen: order.amountFen });
    } catch (cause) { await refresh(); setError(errorMessage(cause)); }
    finally { setBusy(false); }
  }

  async function checkOrder(orderId: string) {
    setBusy(true); setError(null);
    try {
      const result = await window.coach.getBillingOrderStatus(orderId);
      await refresh();
      notify(result.order.status === 'paid' ? '该订单已到账'
        : result.order.status === 'pending' ? '支付状态尚未确认，请稍后再查' : '该订单已结束',
      result.order.status !== 'paid' && result.order.status !== 'pending');
    } catch (cause) { setError(errorMessage(cause)); }
    finally { setBusy(false); }
  }

  async function loadMoreOrders() {
    if (!nextOrdersCursor || ordersBusy) return;
    setOrdersBusy(true);
    try {
      const page = await window.coach.listBillingOrders(nextOrdersCursor);
      setOrders((current) => [...current, ...page.items.filter((item) => !current.some((existing) => existing.id === item.id))]);
      setNextOrdersCursor(page.nextCursor);
    } catch (cause) { setError(errorMessage(cause)); }
    finally { setOrdersBusy(false); }
  }

  function orderStatus(order: BillingOrderSummary): { text: string; tone: string } {
    if (order.status === 'refunded') return { text: '已退款', tone: '' };
    if (order.refundStatus === 'pending') return { text: '退款中', tone: 'orange' };
    if (order.status === 'paid') return { text: '已到账', tone: 'green' };
    if (order.status === 'closed') return { text: '已关闭', tone: 'red' };
    return { text: '待支付', tone: 'orange' };
  }

  return <>
    <PageHeading title="账户与时长" description="查看可用面试时长并购买。" actions={<button type="button" className="button secondary" disabled={busy || loading} onClick={() => void refresh()} title="刷新账户状态"><RefreshCw size={15} />刷新</button>} />
    {error && <div className="callout error" role="alert">{error}</div>}
    {!status ? <div className="loading-state">{loading ? <Spinner label="正在读取账户" /> : <button type="button" className="button secondary" onClick={() => void refresh()}><RefreshCw size={15} />重试</button>}</div> : !status.configured ?
      <section className="account-empty"><WalletCards size={24} /><h2>账户服务尚未启用</h2><p>当前仍可使用本地练习。线上服务启用后，可在这里登录并购买面试时长。</p></section>
      : !status.account ? <div className="account-login-layout">
        {auth?.emailLogin ? <EmailAuthPanel capabilities={auth} onAuthenticated={authenticated} /> : <div className="callout">{auth ? '邮箱登录服务暂未开启。' : loading ? '正在检查登录服务…' : error ? '暂时无法读取登录服务，请恢复连接后刷新。' : '当前后端尚不支持邮箱登录，请更新后端后刷新。'}</div>}
        {(loginAvailable || devAuth) && <details className="account-other-login"><summary>其他登录方式</summary>
          {loginAvailable && <section className="account-empty"><ScanLine size={25} /><h2>微信登录</h2><button type="button" className="button secondary" disabled={busy} onClick={() => void login()}>{busy ? '正在打开…' : deviceId ? '重新打开扫码登录' : '使用微信扫码登录'}</button>{deviceId && <p>请在浏览器中使用微信扫码，完成后会自动返回账户。</p>}</section>}
          {devAuth && <section className="account-empty"><h2>开发测试账户</h2><div className="account-dev-login"><input aria-label="测试账户名" value={devName} maxLength={32} onChange={(event) => setDevName(event.target.value)} /><button type="button" className="button secondary" disabled={busy || !/^[A-Za-z0-9_-]{1,32}$/.test(devName.trim())} onClick={() => void devLogin()}>登录测试账户</button></div><p>仅用于本机测试，与邮箱账户独立。</p></section>}
        </details>}
      </div>
      : <>
        <section className="account-identity panel"><div><h2>{status.account.nickname || '我的账户'}</h2><p>{status.account.email || (status.account.openid?.startsWith('dev:') ? '开发测试账户' : '微信账户')}{status.account.emailVerified && <span className="pill green">邮箱已验证</span>}</p><small>用户 ID：{status.account.id}</small></div><span className="pill">{status.account.status === 'disabled' ? '已停用' : '正常'}</span></section>
        <section className="account-balance"><div><span>可用面试时长</span><strong>{Math.floor(status.account.balanceSeconds / 60)}<small> 分 {status.account.balanceSeconds % 60} 秒</small></strong><p>服务端统一计费，面试进行时按秒扣除</p></div><button type="button" className="button secondary" disabled={busy} onClick={() => void logout()}><LogOut size={15} />退出登录</button></section>
        {status.usage && <><div className="account-usage">{[
          ['累计购买', `${Math.floor(status.usage.purchasedSeconds / 60)} 分 ${status.usage.purchasedSeconds % 60} 秒`],
          ['已使用', `${Math.floor(status.usage.usedSeconds / 60)} 分 ${status.usage.usedSeconds % 60} 秒`],
          ['已退款', `${Math.floor(status.usage.refundedSeconds / 60)} 分 ${status.usage.refundedSeconds % 60} 秒`],
          ['退款处理中', `${Math.floor(status.usage.refundPendingSeconds / 60)} 分 ${status.usage.refundPendingSeconds % 60} 秒`],
          ['面试次数', `${status.usage.interviewCountComplete ? '' : '已记录 '}${status.usage.interviewCount} 次`],
        ].map(([label, value]) => <div className="panel" key={label}><span>{label}</span><strong>{value}</strong></div>)}</div><p className="account-stat-note">统计截至服务端最近结算；测试入账不计入购买。{!status.usage.interviewCountComplete && '部分历史未记录，次数仅统计可确认的面试。'}</p></>}
        {status.legacyData?.message && <div className="callout account-legacy"><span>{status.legacyData.message}</span>{status.legacyData.available && <button type="button" className="button secondary small" disabled={busy || !status.legacyData.canImport} onClick={() => void importOldData()}>确认并导入旧资料</button>}</div>}
        <BenefitsPanel key={status.account.id} refreshing={loading} busy={busy} setBusy={setBusy}
          disabled={status.account.status === 'disabled'} refreshAccount={refresh} />
        <div className="section-heading"><h2>购买时长</h2></div>
        {devAuth ? <div className="account-plans">{[30, 60, 120].map((minutes) => <article className="account-plan" key={minutes}><strong>{minutes} 分钟</strong><span>本地测试</span><button type="button" className="button primary" disabled={busy} onClick={() => void devCredit(minutes)}>模拟入账</button></article>)}</div>
          : payAvailable && plans.length ? <div className="account-plans">{plans.map((plan) => <article className="account-plan" key={plan.id}><strong>{plan.minutes} 分钟</strong><span>¥{(plan.amountFen / 100).toFixed(2)}</span><button type="button" className="button primary" disabled={busy} onClick={() => { setSelectedPlan(plan); setPolicyAccepted(false); }}>购买</button></article>)}</div> : <div className="callout">{salesUnavailableReason ? `${salesUnavailableReason}，暂不能购买时长。` : '购买服务暂不可用。'}</div>}
        {!devAuth && payAvailable && plans.length > 0 && <p className="account-purchase-rules">购买的时长可累计、无到期日；面试录音启动后按秒扣除。退款由管理员处理，仅支持整笔订单，且账户余额须足以扣回该订单的全部时长。</p>}
        <div className="section-heading"><h2>购买记录</h2></div>
        {orders.length ? <div className="panel account-orders"><table className="list-table"><thead><tr><th>套餐与订单</th><th>时间</th><th>金额</th><th>状态</th><th aria-label="操作" /></tr></thead><tbody>
          {orders.map((order) => {
            const badge = orderStatus(order);
            return <tr key={order.id}>
              <td><div className="cell-title">{order.minutes} 分钟</div><div className="cell-sub">订单号 {order.id}</div></td>
              <td>{formatDate(order.createdAt)}{order.paidAt && <div className="cell-sub">支付于 {formatDate(order.paidAt)}</div>}</td>
              <td>¥{(order.amountFen / 100).toFixed(2)}</td>
              <td><span className={`pill ${badge.tone}`}>{badge.text}</span>{order.refundStatus === 'failed' && <div className="cell-sub">退款未成功</div>}</td>
              <td><div className="table-actions">{order.canResumePayment
                ? <button type="button" className="button secondary small" disabled={busy} onClick={() => void resumePayment(order)}>继续支付</button>
                : order.status === 'pending' ? <button type="button" className="button secondary small" disabled={busy} onClick={() => void checkOrder(order.id)}>查询结果</button> : null}</div></td>
            </tr>;
          })}
        </tbody></table></div> : <div className="account-orders-empty">暂无购买记录</div>}
        {nextOrdersCursor && <div className="account-orders-more"><button type="button" className="button secondary small" disabled={ordersBusy} onClick={() => void loadMoreOrders()}>{ordersBusy ? '读取中…' : '查看更多'}</button></div>}
      </>}
    {selectedPlan && purchasePolicy && <div className="modal-backdrop" role="presentation" onClick={() => setSelectedPlan(null)}><section className="modal account-confirm" role="dialog" aria-modal="true" aria-label="确认购买" onClick={(event) => event.stopPropagation()}><div className="modal-header"><div><h2>确认购买</h2><p>{selectedPlan.minutes} 分钟 · ¥{(selectedPlan.amountFen / 100).toFixed(2)}</p></div><button type="button" className="button ghost icon-only" aria-label="关闭购买确认" onClick={() => setSelectedPlan(null)}><X size={17} /></button></div><div className="modal-body">{error && <div className="callout error" role="alert">{error}</div>}<p>购买时长可累计、无到期日；录音成功启动后按秒计费。整笔退款由管理员处理，账户余额须足以扣回该订单的全部时长。</p><div className="account-policy-links">{([['terms', '用户协议'], ['privacy', '隐私政策'], ['refund', '退款说明']] as const).map(([kind, label]) => <button type="button" className="account-policy-link" key={kind} onClick={() => void openPolicy(kind)}>{label}<ExternalLink size={13} /></button>)}</div><label className="account-policy-check"><input type="checkbox" checked={policyAccepted} onChange={(event) => setPolicyAccepted(event.target.checked)} />我已阅读并同意以上协议与说明</label><button type="button" className="button primary" disabled={busy || !policyAccepted || !payAvailable} onClick={() => void buy()}>{busy ? '创建订单中…' : '确认并获取支付二维码'}</button></div></section></div>}
    {payment && <div className="modal-backdrop" role="presentation" onClick={() => setPayment(null)}><section className="modal account-payment" role="dialog" aria-modal="true" aria-label="微信支付" onClick={(event) => event.stopPropagation()}><div className="modal-header"><div><h2>微信扫码支付</h2><p>{payment.minutes} 分钟 · ¥{(payment.amountFen / 100).toFixed(2)}</p></div><button type="button" className="button ghost icon-only" aria-label="关闭支付二维码" onClick={() => setPayment(null)}><X size={17} /></button></div><div className="modal-body"><img src={payment.qrDataUrl} alt="微信支付二维码" /><p>支付完成后，余额会自动更新。</p><p className="account-payment-rules">时长无到期日，录音启动后按秒计费；整笔退款须由管理员处理，且余额足以扣回本订单时长。</p></div></section></div>}
  </>;
}
