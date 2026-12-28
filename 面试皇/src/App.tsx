import { useEffect, useState } from 'react';
import {
  ArrowRight, BookOpenText, ClipboardList, FileText, History, Keyboard, LayoutDashboard,
  Mic2, Settings2, ShieldCheck, Sparkles, StickyNote, WalletCards, Images, Library, MessagesSquare,
} from 'lucide-react';
import type { Session } from '../shared/contracts';
import { errorMessage, formatDate, formatSessionDuration, useCoachStore, type Page } from './state';
import { EmptyState, PageHeading, Spinner, Toast } from './ui';
import { isAnswerReady } from '../shared/modelReadiness';
import { MockInterviewView } from './views/MockInterviewView';
import { ImagePracticeView } from './views/ImagePracticeView';
import { KnowledgeView } from './views/KnowledgeView';
import { useWorkspaceApi } from './useWorkspace';
import { SessionView } from './views/SessionView';
import { HistoryView } from './views/HistoryView';
import { ResumeView, QuestionsView, CardsView } from './views/LibraryViews';
import { SettingsView } from './views/SettingsView';
import { AccountView } from './views/AccountView';

const navigation: { id: Page; title: string; icon: typeof LayoutDashboard }[] = [
  { id: 'overview', title: '工作台', icon: LayoutDashboard },
  { id: 'mock', title: 'AI 模拟面试', icon: MessagesSquare },
  { id: 'session', title: '对话练习', icon: Mic2 },
  { id: 'image', title: '图片练习', icon: Images },
  { id: 'history', title: '历史与复盘', icon: History },
  { id: 'resume', title: '简历档案', icon: FileText },
  { id: 'knowledge', title: '个人知识库', icon: Library },
  { id: 'questions', title: '练习题库', icon: BookOpenText },
  { id: 'cards', title: '要点卡片', icon: StickyNote },
  { id: 'account', title: '账户与时长', icon: WalletCards },
  { id: 'settings', title: '设置', icon: Settings2 },
];

function RecentSessions({ sessions }: { sessions: Session[] }) {
  const showSession = useCoachStore((state) => state.showSession);
  const setPage = useCoachStore((state) => state.setPage);
  return <section>
    <div className="section-heading">
      <h2>最近的对话练习</h2>
      <button type="button" className="button text-button" onClick={() => setPage('history')}>全部记录 <ArrowRight size={14} /></button>
    </div>
    <div className="panel">
      {sessions.length ? <table className="list-table">
        <thead><tr><th>练习</th><th>时间</th><th>时长</th><th>进度</th><th aria-label="操作" /></tr></thead>
        <tbody>{sessions.slice(0, 5).map((session) => <tr key={session.id}>
          <td><div className="cell-title">{session.title}</div><div className="cell-sub">{session.position || '未指定岗位'}</div></td>
          <td>{formatDate(session.startedAt)}</td>
          <td>{formatSessionDuration(session)}</td>
          <td><span className={`pill ${session.report ? 'green' : session.endedAt ? 'orange' : ''}`}>{session.report ? (session.report.source === 'local' ? '基础统计' : '已复盘') : session.endedAt ? '待复盘' : '未结束'}</span></td>
          <td><div className="table-actions"><button type="button" className="button secondary small" onClick={() => showSession(session.id)}>查看</button></div></td>
        </tr>)}</tbody>
      </table> : <EmptyState icon={<ClipboardList size={28} />} title="还没有练习记录" description="录制一次对话，结束后即可回听录音、校正转写并生成复盘。" action={<button type="button" className="button primary small" onClick={() => setPage('session')}>开始练习</button>} />}
    </div>
  </section>;
}

function Overview() {
  const bootstrap = useCoachStore((state) => state.bootstrap)!;
  const setPage = useCoachStore((state) => state.setPage);
  const liveSessionId = useCoachStore((state) => state.liveSessionId);
  const { sessions, resume, cards, keyStatus } = bootstrap;
  const account = useCoachStore((state) => state.account);
  const asrReady = account?.configured ? Boolean(account.capabilities?.asr) : Boolean(bootstrap.settings.xfyunAppId.trim() &&
    bootstrap.settings.xfyunAccessKeyId.trim() && keyStatus.xfyunSecret);
  const llmReady = isAnswerReady(bootstrap,account);
  const api = useWorkspaceApi();
  const [mockStats, setMockStats] = useState<{total:number;open:number} | null>(null);
  useEffect(() => {
    let current = true;
    void api.listMocks().then(runs => {
      if (current) setMockStats({total:runs.length, open:runs.filter(r => !r.endedAt).length});
    }).catch(() => undefined);
    return () => {current = false;};
  }, [api]);
  const totalMinutes = Math.round(sessions.reduce((sum, session) => sum + Math.max(0, session.activeMs ?? ((session.endedAt ?? session.startedAt) - session.startedAt)), 0) / 60000);
  const modes = [
    {page:'mock', icon:MessagesSquare, title:'AI 模拟面试', text:'从岗位或题库开始，逐题回答、追问和复练。', hint:mockStats?.open ? `${mockStats.open} 场可继续` : '开始模拟'},
    {page:'session', icon:Mic2, title:'对话练习', text:'分开记录双方声音，回听录音并分析表达。',hint:liveSessionId ? '返回练习' : '新建练习'},
    {page:'image', icon:Images, title:'图片练习', text:'按顺序添加题图，查看解题步骤和关键条件。',hint:'选择题图'},
  ] as const;
  return <>
    <PageHeading title="工作台" description="选择今天的练习方式，或继续上次的进度。" />
    <div className="practice-tiles">
      {modes.map(({page,icon:Icon,title,text,hint}) => <button key={page} className="practice-tile" onClick={()=>setPage(page)}>
        <Icon size={22} strokeWidth={1.7}/><strong>{title}</strong><span>{text}</span>
        <b>{hint}<ArrowRight size={14}/></b>
      </button>)}
    </div>
    <div className="practice-summary" aria-label="本机统计">
      <span>模拟面试 <b>{mockStats?.total ?? '—'}</b> 场</span>
      <span>对话练习 <b>{sessions.length}</b> 场</span>
      <span>对话时长 <b>{totalMinutes}</b> 分钟</span>
      <span>练习题集 <b>{bootstrap.questionSets.length}</b> 组</span>
    </div>
    <RecentSessions sessions={sessions} />
    <div className="section-heading"><h2>准备概况</h2></div>
    <div className="overview-grid">
      <button type="button" className="panel stat" style={{ textAlign: 'left' }} onClick={() => setPage('resume')}><div className="stat-label"><span>简历档案</span><FileText size={15} /></div><div className="stat-value" style={{ fontSize: 16 }}>{resume ? '已导入' : '待导入'}</div><div className="stat-note">{resume?.filename || '导入 PDF 简历'}</div></button>
      <button type="button" className="panel stat" style={{ textAlign: 'left' }} onClick={() => setPage('cards')}><div className="stat-label"><span>要点卡片</span><StickyNote size={15} /></div><div className="stat-value">{cards.length} <span style={{ fontSize: 13, fontWeight: 500 }}>张</span></div><div className="stat-note">练习时可打开提词窗口</div></button>
      <button type="button" className="panel stat" style={{ textAlign: 'left' }} onClick={() => setPage('settings')}><div className="stat-label"><span>语音与模型</span><Settings2 size={15} /></div><div className="stat-value" style={{ fontSize: 16 }}>{asrReady && llmReady ? '已配置' : '待配置'}</div><div className="stat-note">语音识别 {asrReady ? '可用' : '待设置'} · 语言模型 {llmReady ? '可用' : '待设置'}</div></button>
    </div>
  </>;
}

export default function App() {
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const bootstrap = useCoachStore((state) => state.bootstrap);
  const account = useCoachStore((state) => state.account);
  const setBootstrap = useCoachStore((state) => state.setBootstrap);
  const setAccount = useCoachStore((state) => state.setAccount);
  const setCaptureProtection = useCoachStore((state) => state.setCaptureProtection);
  const page = useCoachStore((state) => state.page);
  const setPage = useCoachStore((state) => state.setPage);
  const liveSessionId = useCoachStore((state) => state.liveSessionId);
  const capturePhase = useCoachStore((state) => state.capturePhase);
  const contentProtection = useCoachStore((state) => state.bootstrap?.settings.contentProtection);
  const captureProtection = useCoachStore((state) => state.bootstrap?.captureProtection);
  const notice = useCoachStore((state) => state.notice);
  const dismissNotice = useCoachStore((state) => state.dismissNotice);

  async function load() {
    setLoading(true);
    setLoadError(null);
    try {
      const billingMode = await window.coach.getBillingMode();
      const currentAccount = billingMode
        ? await window.coach.getAccountStatus().catch(() => ({ configured: true, account: null }))
        : { configured: false, account: null };
      const workspace = await window.coach.getBootstrap();
      if (workspace.accountId !== undefined && workspace.accountId !== (currentAccount.account?.id ?? null)) throw new Error('账户状态已变化，请重试');
      useCoachStore.getState().replaceAccountWorkspace(currentAccount, workspace);
      if (currentAccount.configured && !currentAccount.account) setPage('account');
    } catch (error) {
      setLoadError(errorMessage(error));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => { void load(); }, []);
  useEffect(() => window.coach.onAccountInvalidated(message => {
    useCoachStore.getState().clearAccountWorkspace();
    useCoachStore.getState().notify(message, message !== '已退出登录');
  }), []);
  useEffect(() => window.coach.onCaptureProtectionChanged(setCaptureProtection), [setCaptureProtection]);
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(dismissNotice, 5000);
    return () => window.clearTimeout(timer);
  }, [notice?.id]);

  useEffect(() => { window.scrollTo(0,0); }, [page]);
  if (loading || (!bootstrap && !(account?.configured && !account.account))) return <div className="loading-state">{loadError ? <div className="stack" style={{ textAlign: 'center' }}><div>无法加载本地数据：{loadError}</div><button type="button" className="button secondary" onClick={() => void load()}>重试</button></div> : <Spinner label="正在打开工作台" />}</div>;

  if (account?.configured && !account.account) return <div className="account-gate"><div className="brand"><span className="brand-mark"><Mic2 size={17} /></span><span>AI 面试陪练</span></div><main className="workspace-content"><AccountView /></main><Toast /></div>;
  if (!bootstrap) return <Spinner label="正在加载账户资料" />;

  const activeLabel = navigation.find((item) => item.id === page)?.title || '工作台';
  return <div className={`app-shell ${page === 'session' && liveSessionId ? 'interview-active' : ''}`}>
    <aside className="sidebar">
      <div className="brand"><span className="brand-mark"><Mic2 size={17} /></span><span>AI 面试陪练</span></div>
      <nav className="nav-group" aria-label="主导航">
        {navigation.map(({ id, title, icon: Icon }) => <button key={id} type="button" className={`nav-item ${page === id ? 'active' : ''}`} onClick={() => setPage(id)} aria-current={page === id ? 'page' : undefined}>
          <Icon size={17} strokeWidth={1.9} />{title}{id === 'session' && liveSessionId && <span className="status-dot live" style={{ marginLeft: 'auto' }} />}
        </button>)}
      </nav>
      {page === 'session' && <div className="shortcut-guide" role="group" aria-label="录音快捷键">
        <div className="shortcut-guide-title"><Keyboard size={14} />录音快捷键</div>
        <div className="shortcut-guide-list">
          <div className="shortcut-guide-row"><kbd>A+S</kbd><span>普通作答</span></div>
          <div className="shortcut-guide-row"><kbd>A+S+D</kbd><span>结合简历作答</span></div>
          <div className="shortcut-guide-row"><kbd>Q+W+E</kbd><span>截图作答</span></div>
          <div className="shortcut-guide-row"><kbd>Q+W</kbd><span>深度截图</span></div>
        </div>
      </div>}
      <div className="sidebar-footer">本地个人工作区<br />练习记录保存在这台电脑上</div>
    </aside>
    <div className="workspace">
      <header className="topbar"><div className="topbar-title"><span>工作区</span><ArrowRight size={13} /><strong>{activeLabel}</strong></div><div className="topbar-actions">
        {capturePhase === 'paused' && <button type="button" className="button ghost small" onClick={() => setPage('session')}>已暂停 · 返回练习</button>}
        {capturePhase === 'recording' && <button type="button" className="button ghost small" onClick={() => setPage('session')}><span className="status-dot live" />录音中</button>}
        <button type="button" className="button ghost icon-only" title="设置" aria-label="设置" onClick={() => setPage('settings')}><Settings2 size={17} /></button>
      </div></header>
      <div className={`capture-protection-strip ${contentProtection && captureProtection?.enabled && !captureProtection.error ? 'enabled' : 'warning'}`} role="status">
        <ShieldCheck size={14} />
        <span>{captureProtection?.error ? '窗口保护状态异常' : contentProtection === false ? '窗口保护已关闭，共享画面可能包含本软件' : '窗口保护仅对支持的采集方式生效'}</span>
        <strong>{captureProtection?.error || (contentProtection === false ? '窗口会进入共享画面' : captureProtection?.enabled ? '窗口保护已启用' : captureProtection?.supported ? '窗口保护未启用' : '仅 Windows 支持')}</strong>
      </div>
      <main className="workspace-content" key={bootstrap.accountId ?? 'local'}>
        <div style={{ display: page === 'session' ? 'block' : 'none' }}><SessionView /></div>
        {page === 'overview' && <Overview />}
        {page === 'mock' && <MockInterviewView />}
        {page === 'image' && <ImagePracticeView />}
        {page === 'knowledge' && <KnowledgeView />}
        {page === 'history' && <HistoryView />}
        {page === 'resume' && <ResumeView />}
        {page === 'questions' && <QuestionsView />}
        {page === 'cards' && <CardsView />}
        {page === 'account' && <AccountView />}
        {page === 'settings' && <SettingsView />}
      </main>
    </div>
    <Toast />
  </div>;
}
