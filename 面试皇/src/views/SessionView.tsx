import { useWorkspaceApi, useWorkspaceAction } from '../useWorkspace';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, AudioLines, Camera, CircleAlert, FileText, Headphones, Mic2, MoreHorizontal, PanelTop, Pause, Play, Plus, ScanSearch, Sparkles, Square, StickyNote, Volume2 } from 'lucide-react';
import { parseAnswerSections } from '../../shared/answerSections';
import { isAnswerReady } from '../../shared/modelReadiness';
import type { AudioRole, PracticeAnswerEvent, PracticeAnswerMode, RealtimeAsrEvent, Utterance, VisionAnswerMode } from '../../shared/contracts';
import { createCapture, type AudioChunk, type CaptureStatus, type RecordingChunk } from '../audio/capture';
import { AudioDeviceSelectors } from '../audio/AudioDeviceSelectors';
import { trimWavChunk } from '../audio/trimWavChunk';
import { selectRecentQuestion, type QuestionCandidate } from '../practice/questionTrigger';
import { drainRecordingSegment, RecordingClock } from '../practice/recordingSegment';
import { errorMessage, formatOffset, useCoachStore, type CapturePhase } from '../state';
import { EmptyState, PageHeading, Spinner } from '../ui';
import './sessionControls.css';

const roleName: Record<AudioRole, string> = { self: '我', interviewer: '对方' };
const requirementTemplates = [
  { id: 'frontend', label: '前端工程师', requirements: '熟悉 HTML、CSS、JavaScript 和 TypeScript，能够开发响应式页面。\n有 React 或 Vue 开发经验，理解组件化、状态管理和接口联调。\n关注页面性能、可访问性、自动化测试和前端工程化。' },
  { id: 'java-backend', label: 'Java 后端工程师', requirements: '熟悉 Java、Spring Boot 和 RESTful API 设计。\n掌握 MySQL、Redis 等数据存储方案，能分析性能和并发问题。\n具备服务测试、部署和线上故障排查经验。' },
  { id: 'python-backend', label: 'Python 后端工程师', requirements: '熟悉 Python，能够使用 FastAPI 或 Django 开发后端服务。\n掌握数据库设计、接口开发、缓存和异步任务处理。\n重视自动化测试、性能优化及服务部署与监控。' },
  { id: 'test-engineer', label: '测试开发工程师', requirements: '能够分析需求并制定功能、接口和性能测试方案。\n熟悉至少一种自动化测试框架，能编写和维护测试脚本。\n了解缺陷跟踪、持续集成和测试结果分析。' },
  { id: 'algorithm', label: '算法工程师', requirements: '熟悉 Python、机器学习与深度学习基础，能够使用 PyTorch 训练模型。\n具备数据清洗、实验设计、模型评估和误差分析能力。\n了解模型部署、推理性能优化及实际业务指标。' },
  { id: 'data-analyst', label: '数据分析师', requirements: '熟悉 SQL 和 Python，能够清洗、分析和可视化业务数据。\n能建立指标体系，设计分析方案并解释数据变化。\n具备向业务团队清晰表达结论和建议的能力。' },
  { id: 'product-manager', label: '产品经理', requirements: '能够收集用户和业务需求，明确问题、目标及优先级。\n熟悉需求文档、原型设计和跨团队协作流程。\n能通过数据指标、用户反馈和实验结果评估产品效果。' },
  { id: 'designer', label: 'UI/UX 设计师', requirements: '能够完成用户研究、交互流程、界面设计和设计规范。\n熟悉常用设计工具，能与产品及开发团队协作落地。\n关注易用性、可访问性和设计方案的验证与迭代。' },
  { id: 'sre', label: '运维 / SRE 工程师', requirements: '熟悉 Linux、网络基础和常见服务的部署维护。\n了解容器、持续集成、监控告警与自动化运维。\n能够处理线上故障，分析根因并改进系统可靠性。' },
] as const;
type AsrMode = 'off' | 'batch' | 'realtime';
type AnswerPhase = 'idle' | 'starting' | 'streaming' | 'done' | 'cancelled' | 'error';
type AnswerKind = PracticeAnswerMode | 'vision-standard' | 'vision-deep';
type AnswerHistoryItem = { id: number; startMs: number; question: string; mode: AnswerKind; text: string; phase: AnswerPhase };

function answerKindLabel(mode: AnswerKind): string {
  return mode === 'resume' ? '结合简历' : mode === 'vision-standard' ? '截图作答' : mode === 'vision-deep' ? '深度截图' : '普通作答';
}

export function SessionView() {
  const coach = useWorkspaceApi();
  const mountedRef = useRef(true);
  const bootstrap = useCoachStore((state) => state.bootstrap)!;
  const liveSessionId = useCoachStore((state) => state.liveSessionId);
  const capturePhase = useCoachStore((state) => state.capturePhase);
  const setCapturePhase = useWorkspaceAction('setCapturePhase');
  const setSessionWarning = useWorkspaceAction('setSessionWarning');
  const setLiveSessionId = useWorkspaceAction('setLiveSessionId');
  const upsertSession = useWorkspaceAction('upsertSession');
  const removeSession = useWorkspaceAction('removeSession');
  const showSession = useWorkspaceAction('showSession');
  const setPage = useWorkspaceAction('setPage');
  const notify = useWorkspaceAction('notify');
  const [title, setTitle] = useState('对话练习');
  const [position, setPosition] = useState(bootstrap.settings.position);
  const [jobRequirements, setJobRequirements] = useState('');
  const [useKnowledge, setUseKnowledge] = useState(false);
  const [systemAudio, setSystemAudio] = useState(bootstrap.settings.captureSystemAudio);
  const [microphoneDeviceId, setMicrophoneDeviceId] = useState(bootstrap.settings.microphoneDeviceId);
  const [interviewerDeviceId, setInterviewerDeviceId] = useState(bootstrap.settings.interviewerDeviceId);
  const [recordingConfirmed, setRecordingConfirmed] = useState(false);
  const [remoteInformed, setRemoteInformed] = useState(false);
  const [channelStatus, setChannelStatus] = useState<Partial<Record<AudioRole, CaptureStatus>>>({});
  const [transcribing, setTranscribing] = useState(0);
  const [skippedChunks, setSkippedChunks] = useState(0);
  const [silentChunks, setSilentChunks] = useState<Record<AudioRole, number>>({ self: 0, interviewer: 0 });
  const [emptyTranscripts, setEmptyTranscripts] = useState(0);
  const [transcriptionError, setTranscriptionError] = useState<string | null>(null);
  const [asrMode, setAsrMode] = useState<AsrMode>('off');
  const [realtimeStatus, setRealtimeStatus] = useState<'ready' | 'reconnecting' | null>(null);
  const [realtimeError, setRealtimeError] = useState<string | null>(null);
  const [partial, setPartial] = useState<Partial<Record<AudioRole, string>>>({});
  const [answerQuestion, setAnswerQuestion] = useState('');
  const [answerPhase, setAnswerPhase] = useState<AnswerPhase>('idle');
  const [answerMode, setAnswerMode] = useState<AnswerKind>('standard');
  const [answerText, setAnswerText] = useState('');
  const [answerHistory, setAnswerHistory] = useState<AnswerHistoryItem[]>([]);
  const [answerError, setAnswerError] = useState<string | null>(null);
  const [clock, setClock] = useState(Date.now());
  const [paidBalance, setPaidBalance] = useState<{ seconds: number; receivedAt: number } | null>(null);
  const [manualRole, setManualRole] = useState<AudioRole>('interviewer');
  const [manualText, setManualText] = useState('');
  const [manualBusy, setManualBusy] = useState(false);
  const [finishingReport, setFinishingReport] = useState(false);
  const [pauseConfirmed, setPauseConfirmed] = useState<boolean | null>(null);
  const [pauseNote, setPauseNote] = useState('');
  const [saveFailed, setSaveFailed] = useState(false);
  const captureRef = useRef<ReturnType<typeof createCapture> | null>(null);
  const captureFailedRef = useRef<Error | null>(null);
  const pendingRef = useRef(new Set<Promise<void>>());
  const transcriptionWarnedRef = useRef(false);
  const skippedChunksRef = useRef(0);
  const silentChunksRef = useRef<Record<AudioRole, number>>({ self: 0, interviewer: 0 });
  const emptyTranscriptsRef = useRef(0);
  const transcriptionErrorRef = useRef<string | null>(null);
  const transcriptBottomRef = useRef<HTMLDivElement>(null);
  const answerBottomRef = useRef<HTMLDivElement>(null);
  const currentSessionIdRef = useRef<string | null>(null);
  const asrModeRef = useRef<AsrMode>('off');
  const capturePhaseRef = useRef(capturePhase);
  const activeAnswerIdRef = useRef<string | null>(null);
  const activeHistoryIdRef = useRef<number | null>(null);
  const answerPendingRef = useRef(false);
  const answerGenerationRef = useRef(0);
  const answerStartChainRef = useRef<Promise<unknown>>(Promise.resolve());
  const earlyAnswerEventsRef = useRef(new Map<string, PracticeAnswerEvent[]>());
  const answerQuestionRef = useRef(answerQuestion);
  const lastQuestionCandidateRef = useRef<QuestionCandidate | null>(null);
  const manualQuestionOverrideRef = useRef(false);
  const answerShortcutRef = useRef<(mode: AnswerKind) => void>(() => undefined);
  const batchAsrReadyRef = useRef(false);
  const seenRealtimeFinalsRef = useRef(new Set<string>());
  const priorUtterances = useRef(new Set<string>());
  const realtimeChunksRef = useRef<Record<AudioRole, AudioChunk[]>>({ self: [], interviewer: [] });
  const realtimeFinalEndRef = useRef<Record<AudioRole, number>>({ self: 0, interviewer: 0 });
  const latestInterviewerActivityMsRef = useRef(0);
  const realtimeReplayTruncatedRef = useRef(false);
  const realtimeTimestampMissingRef = useRef(false);
  const realtimeErrorRef = useRef<string | null>(null);
  const interviewerFinalSegmentsRef = useRef<Array<{ content: string; startMs: number; endMs: number; utteranceId?: string }>>([]);
  const timeline = useRef(new RecordingClock());
  const recordingWarnings = useRef(new Set<string>());
  const session = bootstrap.sessions.find((item) => item.id === liveSessionId) || null;
  const utterances = session?.utterances || [];
  const account = useCoachStore((state) => state.account);
  const asrReady = account?.configured ? Boolean(account.capabilities?.asr) : Boolean(bootstrap.settings.xfyunAppId.trim() &&
    bootstrap.settings.xfyunAccessKeyId.trim() && bootstrap.keyStatus.xfyunSecret);
  const llmReady = isAnswerReady(bootstrap, account);
  const visionReady = isAnswerReady(bootstrap, account, true);
  capturePhaseRef.current = capturePhase;
  answerQuestionRef.current = answerQuestion;
  batchAsrReadyRef.current = asrReady;
  answerShortcutRef.current = (mode) => {
    if (capturePhaseRef.current !== 'recording') return;
    const active = document.activeElement;
    if (document.hasFocus() &&
        (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement || active instanceof HTMLSelectElement || active instanceof HTMLElement && active.isContentEditable)) return;
    if (mode === 'vision-standard' || mode === 'vision-deep') {
      if (!visionReady) return notify('请先配置支持图片输入的模型', true);
      void startVisionAnswer(mode === 'vision-deep' ? 'deep' : 'standard');
      return;
    }
    if (!llmReady) return notify('请先配置语言模型', true);
    if (mode === 'resume' && !useCoachStore.getState().bootstrap?.resume) return notify('请先导入简历', true);
    const question = answerQuestionRef.current.trim();
    if (!question) return notify('请先输入或识别一道问题', true);
    void startAnswer(question, mode);
  };

  useEffect(() => {
    mountedRef.current = true;
    const removeAsr = coach.onRealtimeAsrEvent(handleRealtimeAsrEvent);
    const removeAnswer = coach.onPracticeAnswerEvent(handleAnswerEvent);
    const removeBalance = coach.onBillingBalanceChanged((seconds) => setPaidBalance({ seconds, receivedAt: Date.now() }));
    const removeShortcut = coach.onAnswerShortcutEvent((event) => {
      if (event.type === 'error') notify(`回答快捷键不可用：${event.message}`, true);
      else answerShortcutRef.current(event.mode);
    });
    return () => {
      mountedRef.current = false;
      answerGenerationRef.current++;
      asrModeRef.current = 'off';
      const capture = captureRef.current;
      captureRef.current = null;
      if (capture) void capture.stop().catch(() => undefined);
      currentSessionIdRef.current = null;
      removeAsr();
      removeAnswer();
      removeBalance();
      removeShortcut();
    };
  }, []);

  useEffect(() => {
    if (capturePhase !== 'recording') return;
    const timer = window.setInterval(() => setClock(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [capturePhase]);
  useEffect(() => {
    const scroll = transcriptBottomRef.current?.parentElement;
    if (scroll) scroll.scrollTop = scroll.scrollHeight;
  }, [utterances.length, answerHistory.length, answerText.length, partial.self, partial.interviewer]);
  useEffect(() => {
    const scroll = answerBottomRef.current?.parentElement;
    if (scroll) scroll.scrollTop = scroll.scrollHeight;
  }, [answerText.length]);
  useEffect(() => {
    if (!liveSessionId) {
      setPosition(bootstrap.settings.position);
      setSystemAudio(bootstrap.settings.captureSystemAudio);
      setMicrophoneDeviceId(bootstrap.settings.microphoneDeviceId);
      setInterviewerDeviceId(bootstrap.settings.interviewerDeviceId);
    }
  }, [bootstrap.settings.position, bootstrap.settings.captureSystemAudio, bootstrap.settings.microphoneDeviceId, bootstrap.settings.interviewerDeviceId, liveSessionId]);

  const audioWarning = useMemo(() => Object.values(channelStatus).find((status) => status?.state === 'error'), [channelStatus]);
  const answerSections = useMemo(() => answerMode === 'standard' || answerMode === 'resume'
    ? parseAnswerSections(answerText, answerMode, answerPhase === 'done')
    : [], [answerMode, answerText, answerPhase]);
  const hasVisibleAnswerSection = answerSections.some((section) => section.content);
  const conversationItems = useMemo(() => [
    ...utterances.map((item) => ({ type: 'utterance' as const, startMs: item.startMs, item })),
    ...answerHistory.filter((item) => item.text.trim()).map((item) => ({ type: 'answer' as const, startMs: item.startMs, item })),
  ].sort((left, right) => left.startMs - right.startMs), [utterances, answerHistory]);

  function changeAsrMode(mode: AsrMode) {
    asrModeRef.current = mode;
    setAsrMode(mode);
  }

  function updateQuestionCandidate(candidate: QuestionCandidate | null) {
    if (!candidate) return;
    const previous = lastQuestionCandidateRef.current;
    if (previous?.utteranceId === candidate.utteranceId && previous.question === candidate.question) return;
    lastQuestionCandidateRef.current = candidate;
    if (!manualQuestionOverrideRef.current) {
      answerQuestionRef.current = candidate.question;
      setAnswerQuestion(candidate.question);
    }
  }

  async function persistFinal(sessionId: string, role: AudioRole, content: string, startMs: number, endMs: number, suggestQuestion = true) {
    const previous = useCoachStore.getState().bootstrap?.sessions.find((item) => item.id === sessionId)?.utterances;
    const normalized = content.replace(/[\s，。？！?.,]/g, '');
    if (previous?.some((item) => !priorUtterances.current.has(item.id) && item.role === role && item.content.replace(/[\s，。？！?.,]/g, '') === normalized && Math.abs(item.endMs - endMs) < 1500)) return;
    const saved = await coach.appendUtterance({ sessionId, role, content, startMs: Math.round(startMs), endMs: Math.round(Math.max(startMs, endMs)) });
    const current = useCoachStore.getState().bootstrap?.sessions.find((item) => item.id === sessionId);
    if (!current) return;
    const updated = [...current.utterances, saved].sort((a, b) => a.startMs - b.startMs);
    upsertSession({ ...current, utterances: updated });
    if (suggestQuestion && role === 'interviewer' && capturePhaseRef.current === 'recording') {
      updateQuestionCandidate(selectRecentQuestion(updated.filter(item => !priorUtterances.current.has(item.id))));
    }
  }

  function trackJob(job: Promise<void>) {
    pendingRef.current.add(job);
    void job.then(() => pendingRef.current.delete(job), () => pendingRef.current.delete(job));
  }

  function completeInterviewerUtterance(sessionId: string, endMs: number) {
    const segments = interviewerFinalSegmentsRef.current;
    interviewerFinalSegmentsRef.current = [];
    if (!segments.length) return;
    const pending = Array.from(pendingRef.current);
    void Promise.allSettled(pending).then(() => {
      if (currentSessionIdRef.current !== sessionId || capturePhaseRef.current !== 'recording'
        || asrModeRef.current !== 'realtime' || latestInterviewerActivityMsRef.current > endMs) return;
      const current = useCoachStore.getState().bootstrap?.sessions.find((item) => item.id === sessionId);
      const beforeBoundary = current?.utterances.filter((item) => !priorUtterances.current.has(item.id) && item.endMs <= endMs + 1) ?? [];
      if (!beforeBoundary.some((item) => item.role === 'interviewer' && item.endMs >= segments[0].startMs)) return;
      const combined = {
        id: `realtime:${segments[0].utteranceId ?? segments[0].startMs}`,
        role: 'interviewer' as const,
        content: segments.map((segment) => segment.content).join(' ').trim(),
        startMs: segments[0].startMs,
        endMs: segments[segments.length - 1].endMs,
      };
      const questionHistory = [...beforeBoundary, combined];
      updateQuestionCandidate(selectRecentQuestion(questionHistory));
    });
  }

  function fallBackToBatch(sessionId: string, message: string) {
    if (currentSessionIdRef.current !== sessionId || asrModeRef.current !== 'realtime') return;
    changeAsrMode(batchAsrReadyRef.current ? 'batch' : 'off');
    interviewerFinalSegmentsRef.current = [];
    setRealtimeStatus(null);
    realtimeErrorRef.current = message;
    setRealtimeError(message);
    setPartial({});
    void coach.cancelRealtimeAsr(sessionId).catch(() => undefined);
    const replay = realtimeChunksRef.current;
    realtimeChunksRef.current = { self: [], interviewer: [] };
    if (batchAsrReadyRef.current) {
      const pendingFinals = Array.from(pendingRef.current);
      const replayJob = Promise.allSettled(pendingFinals).then(async () => {
        await Promise.all((['self', 'interviewer'] as const).map(async (role) => {
          for (const chunk of replay[role]) {
            try {
              const remaining = trimWavChunk(chunk, realtimeFinalEndRef.current[role]);
               if (remaining) await processAudio(remaining, sessionId);
            } catch {
              realtimeReplayTruncatedRef.current = true;
            }
          }
        }));
      });
      trackJob(replayJob);
    }
    notify(batchAsrReadyRef.current ? '实时语音中断，已改用分段识别' : '实时语音中断；录音仍在本机保存', true);
  }

  function handleRealtimeAsrEvent(event: RealtimeAsrEvent) {
    if (event.sessionId !== currentSessionIdRef.current) return;
    if (event.type === 'status') {
      if (event.status === 'reconnecting') setRealtimeStatus('reconnecting');
      if (event.status === 'ready') setRealtimeStatus('ready');
      if (event.status === 'closed' && capturePhaseRef.current === 'recording') fallBackToBatch(event.sessionId, '实时语音连接已关闭');
      return;
    }
    if (event.type === 'error') {
      if (!event.recoverable && capturePhaseRef.current === 'recording') fallBackToBatch(event.sessionId, event.message);
      return;
    }
    if (event.type === 'backpressure') {
      if (capturePhaseRef.current === 'recording') fallBackToBatch(event.sessionId, '实时语音传输拥塞');
      return;
    }
    if (event.type === 'encoder-reset') {
      setPartial((current) => ({ ...current, [event.role]: '' }));
      return;
    }
    if (asrModeRef.current !== 'realtime') return;
    if (event.type === 'activity') {
      if (event.role === 'interviewer') {
        latestInterviewerActivityMsRef.current = Math.max(latestInterviewerActivityMsRef.current, event.startMs);
      }
      return;
    }
    if (event.type === 'utterance-end') {
      if (event.role !== 'interviewer') return;
      completeInterviewerUtterance(event.sessionId, event.endMs);
      return;
    }
    if (!event.final) {
      setPartial((current) => ({ ...current, [event.role]: event.content }));
      return;
    }
    if (event.utteranceId) {
      if (seenRealtimeFinalsRef.current.has(event.utteranceId)) return;
      seenRealtimeFinalsRef.current.add(event.utteranceId);
    }
    setPartial((current) => ({ ...current, [event.role]: '' }));
    if (event.endMs !== undefined) {
      realtimeFinalEndRef.current[event.role] = Math.max(realtimeFinalEndRef.current[event.role], event.endMs);
      realtimeChunksRef.current[event.role] = realtimeChunksRef.current[event.role].filter((chunk) => chunk.endMs > event.endMs!);
    } else {
      realtimeTimestampMissingRef.current = true;
    }
    const endMs = Math.round(event.endMs ?? timeline.current.elapsed());
    const startMs = Math.round(Math.min(endMs, event.startMs ?? Math.max(0, endMs - 1000)));
    trackJob(persistFinal(event.sessionId, event.role, event.content, startMs, endMs, false).catch((error: unknown) => {
      setTranscriptionError(errorMessage(error));
    }));
    if (event.role === 'interviewer') {
      interviewerFinalSegmentsRef.current.push({ content: event.content, startMs, endMs, utteranceId: event.utteranceId });
      if (event.utteranceEnd !== false) completeInterviewerUtterance(event.sessionId, endMs);
    }
  }

  function handleAnswerEvent(event: PracticeAnswerEvent) {
    if (event.sessionId !== currentSessionIdRef.current) return;
    if (!activeAnswerIdRef.current) {
      if (answerPendingRef.current) {
        const events = earlyAnswerEventsRef.current.get(event.requestId) ?? [];
        if (events.length < 1000) events.push(event);
        earlyAnswerEventsRef.current.set(event.requestId, events);
      }
      return;
    }
    if (event.requestId === activeAnswerIdRef.current) applyAnswerEvent(event);
  }

  function applyAnswerEvent(event: PracticeAnswerEvent) {
    if (event.type === 'start') {
      setAnswerPhase('streaming');
      return;
    }
    if (event.type === 'delta') {
      const historyId = activeHistoryIdRef.current;
      setAnswerText((text) => text + event.text);
      setAnswerHistory((history) => history.map((item) => item.id === historyId ? { ...item, text: item.text + event.text, phase: 'streaming' } : item));
    }
    if (event.type === 'done') {
      const historyId = activeHistoryIdRef.current;
      answerPendingRef.current = false;
      activeAnswerIdRef.current = null;
      activeHistoryIdRef.current = null;
      setAnswerText(event.text);
      setAnswerHistory((history) => history.map((item) => item.id === historyId ? { ...item, text: event.text, phase: 'done' } : item));
      setAnswerPhase('done');
    }
    if (event.type === 'error') {
      const historyId = activeHistoryIdRef.current;
      answerPendingRef.current = false;
      activeAnswerIdRef.current = null;
      activeHistoryIdRef.current = null;
      setAnswerHistory((history) => history.map((item) => item.id === historyId ? { ...item, phase: 'error' } : item));
      setAnswerError(event.message);
      setAnswerPhase('error');
    }
    if (event.type === 'cancelled') {
      const historyId = activeHistoryIdRef.current;
      answerPendingRef.current = false;
      activeAnswerIdRef.current = null;
      activeHistoryIdRef.current = null;
      setAnswerHistory((history) => history.map((item) => item.id === historyId ? { ...item, phase: 'cancelled' } : item));
      setAnswerPhase('cancelled');
    }
  }

  async function beginAnswer(sessionId: string, kind: AnswerKind, question: string, requestStart: () => Promise<{ requestId: string }>) {
    const previousRequestId = activeAnswerIdRef.current;
    const previousHistoryId = activeHistoryIdRef.current;
    if (previousHistoryId !== null) {
      setAnswerHistory((history) => history.map((item) => item.id === previousHistoryId ? { ...item, phase: 'cancelled' } : item));
    }
    setAnswerMode(kind);
    setAnswerText('');
    setAnswerError(null);
    setAnswerPhase('starting');
    const generation = ++answerGenerationRef.current;
    activeHistoryIdRef.current = generation;
    setAnswerHistory((history) => [...history, {
      id: generation, startMs: timeline.current.elapsed(),
      question, mode: kind, text: '', phase: 'starting',
    }]);
    activeAnswerIdRef.current = null;
    answerPendingRef.current = true;
    earlyAnswerEventsRef.current.clear();
    try {
      const request = answerStartChainRef.current.catch(() => undefined).then(async () => {
        if (previousRequestId) await coach.cancelPracticeAnswer(previousRequestId).catch(() => undefined);
        if (generation !== answerGenerationRef.current || currentSessionIdRef.current !== sessionId) return null;
        return requestStart();
      });
      answerStartChainRef.current = request;
      const result = await request;
      if (!result) return;
      const { requestId } = result;
      if (currentSessionIdRef.current !== sessionId || generation !== answerGenerationRef.current) {
        await coach.cancelPracticeAnswer(requestId);
        return;
      }
      activeAnswerIdRef.current = requestId;
      for (const event of earlyAnswerEventsRef.current.get(requestId) ?? []) applyAnswerEvent(event);
      earlyAnswerEventsRef.current.clear();
    } catch (error) {
      if (currentSessionIdRef.current !== sessionId || generation !== answerGenerationRef.current) return;
      answerPendingRef.current = false;
      activeHistoryIdRef.current = null;
      setAnswerHistory((history) => history.map((item) => item.id === generation ? { ...item, phase: 'error' } : item));
      setAnswerError(errorMessage(error));
      setAnswerPhase('error');
    }
  }

  async function startAnswer(question: string, mode: PracticeAnswerMode = 'standard') {
    const sessionId = currentSessionIdRef.current;
    const content = question.trim();
    if (!sessionId || capturePhaseRef.current !== 'recording' || !content || !llmReady) return;
    manualQuestionOverrideRef.current = false;
    answerQuestionRef.current = content;
    setAnswerQuestion(content);
    await beginAnswer(sessionId, mode, content, () => coach.startPracticeAnswer({
      sessionId, question: content, mode, ...(mode === 'resume' && useKnowledge ? { useKnowledge: true } : {}),
    }));
  }

  async function startVisionAnswer(mode: VisionAnswerMode) {
    const sessionId = currentSessionIdRef.current;
    if (!sessionId || capturePhaseRef.current !== 'recording' || !visionReady) return;
    await beginAnswer(sessionId, mode === 'deep' ? 'vision-deep' : 'vision-standard', mode === 'deep' ? '深度截图' : '截图作答',
      () => coach.startVisionAnswer({ sessionId, mode }));
  }

  async function cancelAnswer() {
    if (!answerPendingRef.current) return;
    answerGenerationRef.current += 1;
    const requestId = activeAnswerIdRef.current;
    const historyId = activeHistoryIdRef.current;
    activeAnswerIdRef.current = null;
    activeHistoryIdRef.current = null;
    earlyAnswerEventsRef.current.clear();
    answerPendingRef.current = false;
    setAnswerPhase('cancelled');
    setAnswerHistory((history) => history.map((item) => item.id === historyId ? { ...item, phase: 'cancelled' } : item));
    if (requestId) await coach.cancelPracticeAnswer(requestId).catch(() => undefined);
  }

  async function processAudio(chunk: AudioChunk, sessionId: string): Promise<void> {
    if (asrModeRef.current === 'realtime') {
      const chunks = realtimeChunksRef.current[chunk.role];
      chunks.push(chunk);
      if (chunks.length > 12) {
        chunks.shift();
        realtimeReplayTruncatedRef.current = true;
      }
      return;
    }
    if (asrModeRef.current !== 'batch') return;
    const lastFinalEnd = realtimeFinalEndRef.current[chunk.role];
    const adjusted = lastFinalEnd > chunk.startMs ? trimWavChunk(chunk, lastFinalEnd) : chunk;
    if (!adjusted) return;
    setTranscribing((count) => count + 1);
    try {
      const result = await coach.transcribeAudio({ wavBase64: adjusted.wavBase64, role: adjusted.role });
      const content = result.text.trim();
      if (!content) {
        emptyTranscriptsRef.current += 1;
        setEmptyTranscripts(emptyTranscriptsRef.current);
        return;
      }
      await persistFinal(sessionId, adjusted.role, content, adjusted.startMs, adjusted.endMs);
    } catch (error) {
      transcriptionErrorRef.current = errorMessage(error);
      setTranscriptionError(transcriptionErrorRef.current);
      if (!transcriptionWarnedRef.current) {
        transcriptionWarnedRef.current = true;
        notify(`转写失败：${errorMessage(error)}`, true);
      }
    } finally {
      setTranscribing((count) => Math.max(0, count - 1));
    }
  }

  function trackAudio(chunk: AudioChunk, sessionId: string): Promise<void> {
    const job = processAudio(chunk, sessionId).catch((error: unknown) => {
      setTranscriptionError(errorMessage(error));
    });
    trackJob(job);
    return job;
  }

  function handleStatus(status: CaptureStatus) {
    if (status.state === 'ready') timeline.current.start();
    if (status.state === 'realtime-overflow' || status.state === 'realtime-error') {
      const sessionId = currentSessionIdRef.current;
      if (sessionId) fallBackToBatch(sessionId, status.message || '实时语音音频传输失败');
      return;
    }
    if (status.state === 'silent') {
      if (asrModeRef.current !== 'batch') return;
      const counts = { ...silentChunksRef.current, [status.role]: silentChunksRef.current[status.role] + 1 };
      silentChunksRef.current = counts;
      setSilentChunks(counts);
      return;
    }
    if (status.state === 'skipped') {
      if (asrModeRef.current !== 'batch') return;
      skippedChunksRef.current += 1;
      setSkippedChunks(skippedChunksRef.current);
      return;
    }
    setChannelStatus((current) => ({ ...current, [status.role]: status }));
    if (status.state === 'device-ended' || status.state === 'recording-error') {
      const message = status.message || '录音中断';
      notify(message, true);
      captureFailedRef.current = new Error(message);
      if (capturePhaseRef.current === 'recording') void pause(message);
      return;
    }
    if (status.state === 'error') notify(status.message || '音频设备出现问题', true);
  }

  function saveRecording(chunk: RecordingChunk, sessionId: string): Promise<void> {
    return coach.appendRecordingChunk({ sessionId, role: chunk.role, bytesBase64: chunk.bytesBase64 });
  }

  function changePhase(next: CapturePhase) {
    capturePhaseRef.current = next;
    setCapturePhase(next);
  }

  async function startPart(sessionId: string) {
    const sameSession = () => mountedRef.current && currentSessionIdRef.current === sessionId;
    if (!sameSession()) return;
    captureFailedRef.current = null;
    // Audio offsets exclude pauses. Even identical utterances just before and
    // after a break are distinct turns and must not be deduplicated together.
    const previous = useCoachStore.getState().bootstrap?.sessions.find(item => item.id === sessionId);
    priorUtterances.current = new Set(previous?.utterances.map(item => item.id));
    lastQuestionCandidateRef.current = null;
    setChannelStatus({});
    changeAsrMode('off');
    setRealtimeStatus(null);
    realtimeErrorRef.current = null;
    setRealtimeError(null);
    setPartial({});
    seenRealtimeFinalsRef.current.clear();
    realtimeChunksRef.current = { self: [], interviewer: [] };
    realtimeFinalEndRef.current = { self: 0, interviewer: 0 };
    latestInterviewerActivityMsRef.current = 0;
    interviewerFinalSegmentsRef.current = [];
    if (asrReady) {
      try {
        await coach.startRealtimeAsr(sessionId);
        changeAsrMode('realtime');
        setRealtimeStatus('ready');
      } catch (error) {
        const message = errorMessage(error);
        changeAsrMode('batch');
        realtimeErrorRef.current = message;
        setRealtimeError(message);
        notify(`讯飞实时识别连接失败，改用分段识别：${message}`, true);
      }
    }
    if (!sameSession()) return;
    const capture = createCapture(
      (chunk) => trackAudio(chunk, sessionId),
      handleStatus,
      (chunk) => saveRecording(chunk, sessionId),
      asrModeRef.current === 'realtime' ? async (packet) => {
        if (asrModeRef.current !== 'realtime') return;
        const accepted = await coach.sendRealtimeAsrPacket({ sessionId, packet });
        if (!accepted) fallBackToBatch(sessionId, '实时语音缓冲已满');
      } : undefined,
    );
    captureRef.current = capture;
    await capture.start({ mic: true, system: systemAudio, microphoneDeviceId, interviewerDeviceId,
      requireSystemAudio: Boolean(account?.configured), startOffsetMs: timeline.current.elapsed() });
    if (!sameSession()) { await capture.stop(); return; }
    if (captureFailedRef.current) throw captureFailedRef.current;
    await coach.activatePaidInterview(sessionId);
    if (!sameSession()) { await capture.stop(); return; }
    if (captureFailedRef.current) throw captureFailedRef.current;
    setClock(Date.now());
    changePhase('recording');
    if (bootstrap.settings.answerWindowAutoOpen) {
      void coach.openAnswerWindow({ sessionId, question: answerQuestionRef.current })
        .catch((error: unknown) => notify(`答案窗口打开失败：${errorMessage(error)}`, true));
    }
    if (!asrReady) notify('录音已开始。配置讯飞语音识别后可在下次练习中生成字幕。');
  }

  async function closePart(id: string, action: 'pause' | 'finish') {
    timeline.current.freeze();
    const stopAnswer = cancelAnswer();
    const result = await drainRecordingSegment(
      captureRef.current,
      async () => {
        if (action === 'finish') return coach.releaseCapture(id);
        const confirmed = await coach.pauseCapture(id);
        setPauseConfirmed(confirmed);
        return confirmed;
      },
      () => coach.stopRealtimeAsr(id),
      error => {
        recordingWarnings.current.add(`实时语音收尾失败：${errorMessage(error)}`);
        fallBackToBatch(id, errorMessage(error));
      },
      pendingRef.current,
    );
    if (action === 'finish') await coach.completeCaptureRelease(id);
    await stopAnswer;
    captureRef.current = null;
    changeAsrMode('off');
    setPartial({});
    setRealtimeStatus(null);
    setPaidBalance(null);
    if (result.recordingError) {
      const message = `部分录音保存失败：${errorMessage(result.recordingError)}`;
      recordingWarnings.current.add(message);
      notify(message, true);
    }
    if (action === 'pause') {
      setPauseConfirmed(result.confirmed);
      if (!result.confirmed) recordingWarnings.current.add('暂停时未确认本段结算，请在账户页核对时长。');
    } else if (result.settlementError) {
      throw result.settlementError;
    }
    return { recordingError: result.recordingError, settlementConfirmed: action === 'finish' ? result.confirmed : null };
  }

  async function pause(reason = '') {
    const id = currentSessionIdRef.current;
    if (!id || capturePhaseRef.current !== 'recording') return;
    changePhase('pausing');
    setPauseConfirmed(null);
    setPauseNote(reason);
    try {
      await closePart(id, 'pause');
    } catch (error) {
      setPauseNote(`暂停时发生异常：${errorMessage(error)}`);
      setPauseConfirmed(false);
    } finally {
      const current = useCoachStore.getState().bootstrap?.sessions.find(item => item.id === id);
      if (current) upsertSession({ ...current, activeMs: timeline.current.elapsed() });
      changePhase('paused');
    }
  }

  async function resume() {
    const id = currentSessionIdRef.current;
    if (!id || capturePhaseRef.current !== 'paused' || saveFailed) return;
    changePhase('resuming');
    setPauseNote('');
    let reserved = false;
    try {
      await coach.resumeCapture(id);
      reserved = true;
      await startPart(id);
    } catch (error) {
      if (!mountedRef.current) return;
      if (reserved) {
        changePhase('pausing');
        setPauseConfirmed(null);
        await closePart(id, 'pause').catch(() => setPauseConfirmed(false));
      }
      setPauseNote(`无法继续录音：${errorMessage(error)}。可重试或结束练习。`);
      changePhase('paused');
    }
  }

  async function start() {
    if (capturePhaseRef.current !== 'idle') return;
    if (!title.trim()) return notify('请输入练习名称', true);
    if (!position.trim()) return notify('请输入目标岗位', true);
    if (!recordingConfirmed) return notify('请先确认本次录音范围', true);
    if (systemAudio && !remoteInformed) return notify('请先确认陪练已知情', true);
    changePhase('starting');
    timeline.current = new RecordingClock();
    recordingWarnings.current.clear();
    setPauseNote('');
    setPauseConfirmed(null);
    setSaveFailed(false);
    setAnswerQuestion('');
    answerQuestionRef.current = '';
    lastQuestionCandidateRef.current = null;
    manualQuestionOverrideRef.current = false;
    setAnswerMode('standard');
    setAnswerText('');
    setAnswerHistory([]);
    setAnswerError(null);
    setAnswerPhase('idle');
    setPaidBalance(null);
    activeAnswerIdRef.current = null;
    activeHistoryIdRef.current = null;
    answerPendingRef.current = false;
    answerGenerationRef.current += 1;
    earlyAnswerEventsRef.current.clear();
    realtimeReplayTruncatedRef.current = false;
    realtimeTimestampMissingRef.current = false;
    transcriptionWarnedRef.current = false;
    setChannelStatus({});
    setSkippedChunks(0);
    setSilentChunks({ self: 0, interviewer: 0 });
    setEmptyTranscripts(0);
    setTranscriptionError(null);
    skippedChunksRef.current = 0;
    silentChunksRef.current = { self: 0, interviewer: 0 };
    emptyTranscriptsRef.current = 0;
    transcriptionErrorRef.current = null;
    try {
      const created = await coach.createSession({ title: title.trim(), position: position.trim(), jobRequirements: jobRequirements.trim(), mode: 'practice' });
      if (!mountedRef.current) return;
      currentSessionIdRef.current = created.id;
      upsertSession(created);
      setLiveSessionId(created.id);
      await startPart(created.id);
    } catch (error) {
      const currentId = currentSessionIdRef.current;
      if (currentId) {
        try {
          await closePart(currentId, 'finish');
          await coach.deleteSession(currentId);
          removeSession(currentId);
        } catch { /* Leave the unfinished record available in history. */ }
        setLiveSessionId(null);
      }
      currentSessionIdRef.current = null;
      changePhase('idle');
      changeAsrMode('off');
      const message = errorMessage(error);
      notify(`无法开始录音：${message}`, true);
      if (message.includes('面试时长不足') || message.includes('微信登录') || message.includes('登录已过期')) setPage('account');
    }
  }

  async function finish(withReport = true) {
    const activeId = currentSessionIdRef.current;
    const activeSession = useCoachStore.getState().bootstrap?.sessions.find((item) => item.id === activeId);
    if (!activeSession || !['recording', 'paused'].includes(capturePhaseRef.current)) return;
    changePhase('stopping');
    try {
      const { recordingError, settlementConfirmed } = await closePart(activeSession.id, 'finish');
      const ended = await coach.finishSession(activeSession.id, timeline.current.elapsed());
      upsertSession(ended);
      setLiveSessionId(null);
      changePhase('idle');
      currentSessionIdRef.current = null;
      setUseKnowledge(false);
      const warnings = [
        ...recordingWarnings.current,
        captureFailedRef.current ? `录音中断：${captureFailedRef.current.message}` : '',
        realtimeErrorRef.current ? `实时语音异常：${realtimeErrorRef.current}` : '',
        realtimeErrorRef.current && realtimeReplayTruncatedRef.current ? '实时识别切换时有早期片段未自动补转写，请按录音核对。' : '',
        realtimeErrorRef.current && realtimeTimestampMissingRef.current ? '实时服务未提供字幕时间戳，切换后少量文字可能重复，请按录音核对。' : '',
        skippedChunksRef.current > 0 ? `${skippedChunksRef.current} 个音频片段未生成文字，可按录音补录转写。` : '',
        emptyTranscriptsRef.current > 0 ? `语音服务有 ${emptyTranscriptsRef.current} 次返回空文本。` : '',
        !ended.utterances.length && silentChunksRef.current.self + silentChunksRef.current.interviewer > 0
          ? `已过滤 ${silentChunksRef.current.self + silentChunksRef.current.interviewer} 段静音或低音量音频，请检查输入设备和音量。` : '',
        transcriptionErrorRef.current ? `转写异常：${transcriptionErrorRef.current}` : '',
        settlementConfirmed === false ? '结束时账户服务尚未确认本场时长结算，请在账户页刷新并核对余额。' : '',
      ].filter(Boolean);
      if (warnings.length) setSessionWarning(activeSession.id, warnings.join(' '));
      notify(recordingError ? `会话已结束，但部分录音保存失败：${errorMessage(recordingError)}` : settlementConfirmed === false ? '练习已保存，时长结算尚未确认，请到账户页核对' : '练习已保存', !!recordingError || settlementConfirmed === false);
      setRecordingConfirmed(false);
      setRemoteInformed(false);
      showSession(activeSession.id);
      if (withReport && ended.utterances.length) {
        setFinishingReport(true);
        try {
          const report = await coach.generateReport(activeSession.id);
          upsertSession({ ...ended, report });
          notify(report.notice ?? (report.source === 'local' ? '已生成本地基础统计' : '复盘报告已生成'));
        } catch (error) {
          notify(`报告生成失败：${errorMessage(error)}`, true);
        } finally {
          setFinishingReport(false);
        }
      }
    } catch (error) {
      const message = `结束会话失败：${errorMessage(error)}，请重试保存。`;
      setSaveFailed(true);
      setPauseConfirmed(false);
      setPauseNote(message);
      changePhase('paused');
      notify(message, true);
    }
  }

  useEffect(() => coach.onEntitlementExpired((message) => {
    if (!currentSessionIdRef.current) return;
    notify(message, true);
    if (capturePhaseRef.current === 'recording') void finish();
    else if (capturePhaseRef.current === 'starting' || capturePhaseRef.current === 'resuming') {
      captureFailedRef.current = new Error(message);
    }
  }), [session?.id, capturePhase]);

  useEffect(() => {
    useCoachStore.getState().setEndInterviewForLogout(async () => {
      if (capturePhaseRef.current === 'idle') return;
      if (!['paused', 'recording'].includes(capturePhaseRef.current)) throw new Error('正在切换录音状态，请稍后退出');
      await finish(false);
      if (currentSessionIdRef.current) throw new Error('练习尚未保存，请在对话练习中重试保存');
    });
    return () => useCoachStore.getState().setEndInterviewForLogout(null);
  }, [session?.id, capturePhase]);

  async function appendManual() {
    if (!session || !manualText.trim() || manualBusy) return;
    setManualBusy(true);
    try {
      const offset = timeline.current.elapsed();
      const saved: Utterance = await coach.appendUtterance({ sessionId: session.id, role: manualRole, content: manualText.trim(), startMs: offset, endMs: offset });
      const current = useCoachStore.getState().bootstrap?.sessions.find((item) => item.id === session.id);
      const updated = current ? [...current.utterances, saved].sort((a, b) => a.startMs - b.startMs) : null;
      if (current && updated) upsertSession({ ...current, utterances: updated });
      if (manualRole === 'interviewer' && updated) {
        updateQuestionCandidate(selectRecentQuestion(updated.filter(item => !priorUtterances.current.has(item.id))));
      }
      setManualText('');
    } catch (error) {
      notify(`无法保存文字：${errorMessage(error)}`, true);
    } finally {
      setManualBusy(false);
    }
  }

  async function openTeleprompter() {
    try { await coach.openTeleprompter(); } catch (error) { notify(errorMessage(error), true); }
  }

  async function openAnswerWindow() {
    const sessionId = currentSessionIdRef.current;
    if (!sessionId) return;
    try { await coach.openAnswerWindow({ sessionId, question: answerQuestionRef.current.trim() }); }
    catch (error) { notify(`答案窗口打开失败：${errorMessage(error)}`, true); }
  }

  const elapsed = session ? formatOffset(timeline.current.elapsed()) : '00:00';
  const paused = capturePhase === 'paused';
  const showsPause = paused || capturePhase === 'pausing';
  const phaseLabel = { idle: '待开始', starting: '连接中', recording: '录音中', pausing: '正在暂停',
    paused: '已暂停', resuming: '正在恢复', stopping: '保存中' }[capturePhase];
  const selectedRequirementTemplate = requirementTemplates.find((template) => template.requirements === jobRequirements)?.id ?? '';
  return <>
    {!session && <PageHeading title="对话练习" description="与陪练对话，或自己录音练习。结束后可以分段回听、核对转写并生成复盘。" />}
    {!session ? <div className="split-layout">
      <section className="panel">
        <div className="panel-head"><h2>新建练习</h2><span className="pill">本机录音</span></div>
        <div className="panel-body stack">
          <div className="form-grid">
            <div className="field"><label htmlFor="session-title">练习名称</label><input id="session-title" value={title} maxLength={80} onChange={(event) => setTitle(event.target.value)} placeholder="例如：前端工程师一面" /></div>
            <div className="field"><label htmlFor="session-position">目标岗位</label><input id="session-position" value={position} maxLength={80} onChange={(event) => setPosition(event.target.value)} placeholder="例如：前端工程师" /></div>
          </div>
          <div className="field"><label htmlFor="session-requirements-template">岗位需求模板</label><select id="session-requirements-template" value={selectedRequirementTemplate} onChange={(event) => setJobRequirements(requirementTemplates.find((template) => template.id === event.target.value)?.requirements ?? '')}><option value="">自行填写</option>{requirementTemplates.map((template) => <option value={template.id} key={template.id}>{template.label}</option>)}</select></div>
          <div className="field"><label htmlFor="session-job-requirements">岗位要求（可选）</label><textarea id="session-job-requirements" value={jobRequirements} maxLength={8000} onChange={(event) => setJobRequirements(event.target.value)} placeholder="粘贴与本次练习相关的职位描述或任职要求" /><span className="field-hint">手动作答会向所配置的模型服务发送当前问题、有限的近期对话及相关岗位要求；结合简历作答还会发送选中的简历事实，截图作答会发送截图。</span></div>
          <div className="toggle-row"><div><strong>采集对方声音</strong><span>将会议或陪练的声音与麦克风分开保存</span></div><button type="button" role="switch" aria-checked={systemAudio} aria-label="采集对方声音" className={`toggle ${systemAudio ? 'on' : ''}`} onClick={() => setSystemAudio(!systemAudio)} /></div>
          <AudioDeviceSelectors idPrefix="session" microphoneDeviceId={microphoneDeviceId} interviewerDeviceId={interviewerDeviceId} onMicrophoneChange={setMicrophoneDeviceId} onInterviewerChange={setInterviewerDeviceId} disabled={capturePhase !== 'idle'} />
          <div className="callout"><Headphones size={17} /><span>本次练习会录制麦克风{systemAudio ? interviewerDeviceId ? '及所选输入设备的声音' : '及系统默认播放设备的声音' : ''}，并在本机保存录音。使用耳机能减少回声。</span></div>
          <label className="consent-row"><input type="checkbox" checked={recordingConfirmed} onChange={(event) => setRecordingConfirmed(event.target.checked)} /><span>我已了解本次练习的录音范围</span></label>
          {systemAudio && <label className="consent-row"><input type="checkbox" checked={remoteInformed} onChange={(event) => setRemoteInformed(event.target.checked)} /><span>参与练习的对方已知晓声音会被录制</span></label>}
          <div className="form-actions"><button type="button" className="button primary" onClick={() => void start()} disabled={capturePhase !== 'idle' || !recordingConfirmed || (systemAudio && !remoteInformed)}>{capturePhase === 'starting' ? <Spinner label="正在连接音频" /> : <><Mic2 size={15} />开始录音</>}</button></div>
        </div>
      </section>
      <aside className="stack">
        <section className="panel panel-pad"><div className="eyebrow">音频输入</div><div className="stack" style={{ gap: 12 }}><div className="space-between"><span className="row"><Mic2 size={16} />麦克风</span><span className="pill green">开启</span></div><div className="space-between"><span className="row"><Volume2 size={16} />对方声音</span><span className={`pill ${systemAudio ? 'green' : ''}`}>{systemAudio ? '开启' : '关闭'}</span></div></div></section>
        <section className="panel panel-pad"><div className="eyebrow">准备资料</div><div className="space-between"><span className="row"><StickyNote size={16} />{bootstrap.cards.length} 张要点卡片</span><button type="button" className="button secondary small" onClick={() => void openTeleprompter()}>打开</button></div></section>
        <section className="panel panel-pad"><div className="eyebrow">分段练习</div><p className="field-hint">暂停会停止采集和回答。继续录音时，在本场新增一个录音片段。{account?.configured ? '每段按秒单独结算，服务端确认暂停后停止计费。' : ''}</p></section>
        {!asrReady && <div className="callout warning"><CircleAlert size={17} /><span>未配置讯飞语音识别。录音可保存，但不会生成自动字幕。</span></div>}
      </aside>
    </div> : <section className="interview-page">
      <header className="interview-topbar">
        <div className="interview-heading"><button type="button" className="button ghost icon-only" title={paused ? '返回工作台，保持暂停' : '返回工作台，录音不会自动暂停'} aria-label="返回工作台" onClick={() => setPage('overview')}><ArrowLeft size={17} /></button><div><strong>{session.title}</strong><span>{session.position}</span></div><time className="session-clock" title="实际练习时长，不含暂停时间">{elapsed}</time></div>
        <div className="interview-header-actions">
          <button type="button" className="button secondary small" onClick={() => void openAnswerWindow()} disabled={capturePhase !== 'recording'}><PanelTop size={14} />答案窗口</button>
          <button type="button" className="button secondary small" onClick={() => void openTeleprompter()}><StickyNote size={14} />要点卡片</button>
          {!saveFailed && <button type="button" className={`button small ${paused ? 'primary' : 'secondary'}`}
            onClick={() => paused ? void resume() : void pause()} disabled={capturePhase !== 'recording' && !paused}>
            {capturePhase === 'pausing' || capturePhase === 'resuming' ? <Spinner label={phaseLabel} /> :
              paused ? <><Play size={14} />继续录音</> : <><Pause size={14} />暂停</>}
          </button>}
          <button type="button" className="button danger small" onClick={() => void finish()} disabled={capturePhase !== 'recording' && !paused}>
            {capturePhase === 'stopping' ? <Spinner label="正在保存" /> : <><Square size={13} fill="currentColor" />{saveFailed ? '重试保存' : '结束练习'}</>}
          </button>
        </div>
      </header>
      <div className="interview-edge-status" role="status">
        <span className="edge-status-item"><Mic2 size={14} />麦克风 <strong className={channelStatus.self?.state === 'error' ? 'status-error' : ''}>{showsPause ? '已停止' : channelStatus.self?.state === 'ready' ? '采集中' : channelStatus.self?.state === 'error' ? '异常' : '等待中'}</strong></span>
        <span className="edge-status-item"><Volume2 size={14} />面试官声音 <strong className={channelStatus.interviewer?.state === 'error' ? 'status-error' : ''}>{!systemAudio ? '未启用' : showsPause ? '已停止' : channelStatus.interviewer?.state === 'ready' ? '采集中' : channelStatus.interviewer?.state === 'error' ? '异常' : '等待中'}</strong></span>
        <span className="edge-status-item"><AudioLines size={14} />语音识别 <strong className={realtimeError || transcriptionError ? 'status-error' : ''}>{paused ? '已停止' : capturePhase === 'pausing' ? '正在收尾' : realtimeStatus === 'reconnecting' ? '重连中' : asrMode === 'realtime' ? '实时识别' : asrMode === 'batch' ? '分段识别' : '未启用'}</strong></span>
        <span className="edge-status-item"><span className={`status-dot ${capturePhase === 'recording' ? 'live' : ''}`} />{phaseLabel}</span>
        {capturePhase === 'recording' && paidBalance && <span className="edge-status-item">剩余时长 <strong>{formatOffset(Math.max(0, paidBalance.seconds - Math.floor(Math.max(0, clock - paidBalance.receivedAt) / 1000)) * 1000)}</strong></span>}
      </div>
      {showsPause && <div className={`recording-pause-note ${pauseConfirmed === false || pauseNote ? 'with-warning' : ''}`} role="status">
        <Pause size={15} />
        <div><strong>{pauseNote || (paused ? '录音已暂停' : '已停止采集，正在保存本段录音和转写')}</strong>
          {account?.configured && <span>{pauseConfirmed === false ? '未收到结算确认，仍可能短暂扣时，请在账户页核对余额。' :
            pauseConfirmed ? '本段已结算，暂停期间不扣时。' : '正在确认停止计费，请稍候。'}</span>}
          {paused && !saveFailed && <span>继续录音会在本场新增一段。</span>}
        </div>
      </div>}
      {!showsPause && (skippedChunks > 0 || emptyTranscripts > 0 || transcriptionError || realtimeError || audioWarning?.message) && <div className="interview-warning"><CircleAlert size={16} /><span>{audioWarning?.message ? `${audioWarning.message}。` : ''}{realtimeError ? `讯飞实时识别异常：${realtimeError}。` : ''}{skippedChunks > 0 ? `已有 ${skippedChunks} 个音频片段未生成文字。` : ''}{emptyTranscripts > 0 ? `讯飞语音服务已有 ${emptyTranscripts} 次返回空文本。` : ''}{transcriptionError ? `转写异常：${transcriptionError}。` : ''}请在结束后核对本机录音与转写。</span></div>}
      <div className="interview-columns">
        <section className="interview-transcript" aria-label="实时对话与回答记录">
          <div className="panel-head"><h2>实时对话与回答记录</h2><span className="pill">{utterances.length} 条对话</span></div>
          <div className="transcript-scroll">
            {conversationItems.length || partial.self || partial.interviewer ? <>
              {conversationItems.map((entry) => entry.type === 'utterance'
                ? <div className="utterance" key={entry.item.id}><span className={`avatar ${entry.item.role === 'interviewer' ? 'other' : ''}`}>{entry.item.role === 'self' ? '我' : '对'}</span><div><div className="utterance-head"><strong>{roleName[entry.item.role]}</strong><time>{formatOffset(entry.item.startMs)}</time></div><p>{entry.item.content}</p></div></div>
                : <div className="conversation-answer" key={`answer-${entry.item.id}`}><div className="utterance-head"><strong>辅助回答 · {answerKindLabel(entry.item.mode)}</strong><time>{formatOffset(entry.item.startMs)}</time>{entry.item.phase === 'cancelled' && <span className="conversation-answer-status">已中断</span>}{entry.item.phase === 'error' && <span className="conversation-answer-status">生成失败</span>}</div><span className="conversation-answer-question">{entry.item.question}</span><p>{entry.item.text}</p></div>)}
              {(['interviewer', 'self'] as const).filter((role) => partial[role]).map((role) => <div className="utterance partial-utterance" key={`partial-${role}`}><span className={`avatar ${role === 'interviewer' ? 'other' : ''}`}>{role === 'self' ? '我' : '对'}</span><div><div className="utterance-head"><strong>{roleName[role]}</strong><span>识别中</span></div><p>{partial[role]}</p></div></div>)}
            </> : <EmptyState icon={<AudioLines size={29} />} title={paused ? '练习已暂停' : asrMode === 'off' ? '自动转写未启用' : '等待说话内容'} />}
            <div ref={transcriptBottomRef} />
          </div>
          <div className="transcript-footer"><span className="indicator">{capturePhase === 'recording' ? <><span className="wave"><i /><i /><i /><i /><i /></span>实时记录中</> : phaseLabel}</span><span>{systemAudio ? '我与面试官' : '仅麦克风'}</span></div>
        </section>
        <section className="interview-answer" aria-label="最新辅助回答">
          <div className="panel-head"><h2>最新辅助回答</h2><div className="row-wrap">{answerPhase !== 'idle' && <span className="pill">{answerKindLabel(answerMode)}</span>}<span className={`pill ${answerPhase === 'streaming' ? 'green' : answerPhase === 'error' ? 'red' : ''}`}>{answerPhase === 'starting' ? '连接模型' : answerPhase === 'streaming' ? '生成中' : answerPhase === 'done' ? '已完成' : answerPhase === 'error' ? '失败' : answerPhase === 'cancelled' ? '已取消' : '待生成'}</span>{(answerPhase === 'starting' || answerPhase === 'streaming') && <button type="button" className="button secondary icon-only" title="停止生成" aria-label="停止生成" onClick={() => void cancelAnswer()}><Square size={14} fill="currentColor" /></button>}</div></div>
          <div className="answer-controls"><div className="field"><label htmlFor="answer-question">当前问题</label><textarea id="answer-question" value={answerQuestion} maxLength={2000} onChange={(event) => { manualQuestionOverrideRef.current = true; answerQuestionRef.current = event.target.value; setAnswerQuestion(event.target.value); }} placeholder="输入或等待识别问题" /></div>
            <label className="consent-row answer-knowledge-choice">
              <input type="checkbox" checked={useKnowledge} disabled={!bootstrap.resume || answerPendingRef.current}
                onChange={(event) => setUseKnowledge(event.target.checked)} />
              <span><strong>引用知识库</strong>{bootstrap.resume ? '仅在简历回答时向模型发送相关资料片段。' : '请先导入简历，随后可在简历回答中引用相关资料。'}</span>
            </label>
          </div>
          <div className="answer-scroll" aria-live="polite">
            {answerMode === 'standard' && answerPhase !== 'idle' && answerPhase !== 'done' && <div className="answer-source-note">普通作答未读取简历</div>}
            {answerMode === 'standard' || answerMode === 'resume'
              ? hasVisibleAnswerSection
                ? <div className="answer-section-list">{answerSections.filter((section) => section.content).map((section) => <section className={`answer-section ${section.isPlaceholder ? 'is-placeholder' : ''}`} key={section.key} aria-label={section.label}><h3>{section.label}</h3><p>{section.content}</p></section>)}</div>
                : <div className="answer-empty">{answerPhase === 'starting' || answerPhase === 'streaming' ? '正在生成…' : answerPhase === 'cancelled' ? '已取消' : '暂无回答'}</div>
              : answerText
                ? <p>{answerText}</p>
                : <div className="answer-empty">{answerPhase === 'starting' || answerPhase === 'streaming' ? '正在生成…' : answerPhase === 'cancelled' ? '已取消' : '暂无回答'}</div>}
            {answerError && <div className="callout error"><CircleAlert size={15} /><span>{answerError}</span></div>}
            {!llmReady && <div className="callout warning"><CircleAlert size={15} /><span>语言模型未配置</span></div>}
            <div ref={answerBottomRef} />
          </div>
        </section>
      </div>
      <footer className="interview-tools-footer">
        <div className="interview-answer-actions" role="group" aria-label="辅助回答方式">
          <button type="button" className="button primary" disabled={capturePhase !== 'recording' || !llmReady || !answerQuestion.trim()} onClick={() => void startAnswer(answerQuestion, 'standard')}><Sparkles size={15} /><span>普通回答</span><kbd>A+S</kbd></button>
          <button type="button" className="button secondary" title={bootstrap.resume ? '结合已导入简历回答' : '请先导入简历'} disabled={capturePhase !== 'recording' || !llmReady || !answerQuestion.trim() || !bootstrap.resume} onClick={() => void startAnswer(answerQuestion, 'resume')}><FileText size={15} /><span>简历回答</span><kbd>A+S+D</kbd></button>
          <button type="button" className="button secondary" title="截取鼠标所在屏幕并识别题目" disabled={capturePhase !== 'recording' || !visionReady} onClick={() => void startVisionAnswer('standard')}><Camera size={15} /><span>截图回答</span><kbd>Q+W+E</kbd></button>
          <button type="button" className="button secondary" title="截取鼠标所在屏幕并详细解题" disabled={capturePhase !== 'recording' || !visionReady} onClick={() => void startVisionAnswer('deep')}><ScanSearch size={15} /><span>深度回答</span><kbd>Q+W</kbd></button>
        </div>
        <details className="interview-extras"><summary><MoreHorizontal size={16} />更多工具</summary><div className="interview-extras-content">
          <section><h3>补录文字</h3><div className="stack" style={{ gap: 11 }}><div className="field"><label htmlFor="manual-role">说话人</label><select id="manual-role" value={manualRole} onChange={(event) => setManualRole(event.target.value as AudioRole)}><option value="interviewer">对方</option><option value="self">我</option></select></div><div className="field"><label htmlFor="manual-content">内容</label><textarea id="manual-content" value={manualText} onChange={(event) => setManualText(event.target.value)} placeholder="补充遗漏的对话内容" /></div><button type="button" className="button secondary" disabled={capturePhase !== 'recording' || !manualText.trim() || manualBusy} onClick={() => void appendManual()}>{manualBusy ? <Spinner label="保存中" /> : <><Plus size={14} />添加到转写</>}</button></div></section>
          <section><h3>要点卡片</h3><div className="card-list">{bootstrap.cards.length ? bootstrap.cards.slice(0, 3).map((card) => <div className="note-card" key={card.id}><h3>{card.title}</h3><p>{card.body}</p></div>) : <span className="muted" style={{ fontSize: 12 }}>尚无卡片</span>}</div>{asrMode === 'batch' && silentChunks.self + silentChunks.interviewer > 0 && <p className="field-hint">已过滤静音或低音量音频：麦克风 {silentChunks.self} 段{systemAudio ? `，系统声音 ${silentChunks.interviewer} 段` : ''}。</p>}</section>
        </div></details>
      </footer>
    </section>}
    {finishingReport && <div className="toast"><Spinner label="正在生成复盘报告" /></div>}
  </>;
}
