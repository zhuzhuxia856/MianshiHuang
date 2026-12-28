import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Resume, Session, Settings } from '../shared/contracts';
import { getApiKey, getResume, getSettings } from './storage';
import { resolveModelEndpoint, streamPracticeAnswer, testLlm, transcribeAudio } from './ai';
import { authorizeOwnModel, billingConfigured, paidProviderRoute } from './billingClient';

vi.mock('./storage', () => ({
  getApiKey: vi.fn(),
  getSettings: vi.fn(),
  getResume: vi.fn(),
}));
vi.mock('./billingClient', () => ({
  billingConfigured: vi.fn(() => false),
  paidProviderRoute: vi.fn(),
  authorizeOwnModel: vi.fn(),
}));

const settings: Settings = {
  llmProviderMode: 'platform',
  xfyunAppId: '',
  xfyunAccessKeyId: '',
  asrBaseUrl: 'https://relay.example/openai/v1',
  asrModel: 'whisper-1',
  realtimeAsrUrl: '',
  realtimeAsrModel: '',
  localAsrGateway: false,
  llmBaseUrl: 'https://relay.example/openai/v1',
  llmModel: 'deepseek-chat',
  visionModel: '',
  position: '',
  language: 'zh',
  silenceSeconds: 5,
  triggerPhrases: '',
  programmingLanguage: '',
  answerFormat: 'direct',
  customPrompt: '',
  answerWindowDisplay: 'auto',
  answerWindowAutoOpen: false,
  captureSystemAudio: false,
  microphoneDeviceId: '',
  interviewerDeviceId: '',
  contentProtection: false,
};

const session: Session = {
  id: '11111111-1111-4111-8111-111111111111',
  title: '练习',
  position: '前端开发',
  mode: 'practice',
  startedAt: 0,
  endedAt: null,
  utterances: [],
  report: null,
  recordings: { interviewer: false, self: false },
};

const importedResume: Resume = {
  id: '22222222-2222-4222-8222-222222222222',
  filename: 'resume.pdf',
  text: '私有技能标记',
  profile: { skills: ['私有技能标记'], projects: [], experience: [] },
  importedAt: 0,
};

beforeEach(() => {
  vi.mocked(billingConfigured).mockReturnValue(false);
  vi.mocked(getSettings).mockReturnValue({ ...settings });
  vi.mocked(getApiKey).mockReturnValue('test-secret');
  vi.mocked(getResume).mockReturnValue(null);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('resolveModelEndpoint', () => {
  it.each([
    ['https://relay.example/v1', 'chat/completions', 'https://relay.example/v1/chat/completions'],
    ['https://relay.example/v1/', 'audio/transcriptions', 'https://relay.example/v1/audio/transcriptions'],
    ['https://relay.example/openai/v1/chat/completions', 'chat/completions', 'https://relay.example/openai/v1/chat/completions'],
    ['https://relay.example/openai/v1/audio/transcriptions/', 'audio/transcriptions', 'https://relay.example/openai/v1/audio/transcriptions'],
    ['https://relay.example/openai/v1/chat/completions', 'audio/transcriptions', 'https://relay.example/openai/v1/audio/transcriptions'],
  ] as const)('resolves %s for %s', (base, path, expected) => {
    expect(resolveModelEndpoint(base, path)).toBe(expected);
  });

  it('rejects remote HTTP and URL credentials or query parameters', () => {
    expect(() => resolveModelEndpoint('http://relay.example/v1', 'chat/completions')).toThrow('HTTPS');
    expect(() => resolveModelEndpoint('https://user:pass@relay.example/v1', 'chat/completions')).toThrow('凭证');
    expect(() => resolveModelEndpoint('https://relay.example/v1?api_key=secret', 'chat/completions')).toThrow('参数');
    expect(resolveModelEndpoint('http://127.0.0.1:8000/v1', 'audio/transcriptions'))
      .toBe('http://127.0.0.1:8000/v1/audio/transcriptions');
  });
});

describe('model diagnostics', () => {
  it('uploads WAV audio to a relay transcription endpoint with the saved model and language', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ text: '测试成功' }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(transcribeAudio('UklGRg==')).resolves.toEqual({ text: '测试成功' });
    expect(fetchMock.mock.calls[0][0]).toBe('https://relay.example/openai/v1/audio/transcriptions');
    const request = fetchMock.mock.calls[0][1] as RequestInit;
    expect(request.headers).toMatchObject({ Authorization: 'Bearer test-secret' });
    expect(request.body).toBeInstanceOf(FormData);
    const body = request.body as FormData;
    expect(body.get('model')).toBe('whisper-1');
    expect(body.get('language')).toBe('zh');
    expect(body.get('file')).toBeInstanceOf(Blob);
  });

  it('tests chat with a short request and returns plain text', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ choices: [{ message: { content: '连接成功' } }] }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(testLlm()).resolves.toEqual({ text: '连接成功' });
    expect(fetchMock.mock.calls[0][0]).toBe('https://relay.example/openai/v1/chat/completions');
    const request = fetchMock.mock.calls[0][1] as RequestInit;
    expect(request.headers).toMatchObject({ Authorization: 'Bearer test-secret' });
    expect(JSON.parse(request.body as string)).toMatchObject({ model: 'deepseek-chat', max_tokens: 512 });
  });

  it('uses the platform for model diagnostics even when custom interview answers are selected', async () => {
    vi.mocked(billingConfigured).mockReturnValue(true);
    vi.mocked(getSettings).mockReturnValue({ ...settings, llmProviderMode: 'custom' });
    vi.mocked(paidProviderRoute).mockReturnValue({ url: 'https://coach.example/v1/provider/chat/test',
      headers: { Authorization: 'Bearer account-token' } });
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ choices: [{ message: { content: '平台回复' } }] }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(testLlm()).resolves.toEqual({ text: '平台回复' });
    expect(paidProviderRoute).toHaveBeenCalledWith('test');
    expect(authorizeOwnModel).not.toHaveBeenCalled();
    expect(fetchMock.mock.calls[0][0]).toBe('https://coach.example/v1/provider/chat/test');
    expect((fetchMock.mock.calls[0][1] as RequestInit).headers).toMatchObject({ Authorization: 'Bearer account-token' });
    expect(JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string).model).toBe('server');
  });

  it('explains when reasoning exhausts the test output budget before any answer', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({
      choices: [{ finish_reason: 'length', message: { content: '', reasoning_content: '内部思考' } }],
    }), { status: 200 })));

    await expect(testLlm()).rejects.toThrow('生成正文前耗尽输出额度');
  });

  it.each([
    [400, '请求参数错误'],
    [401, '认证失败'],
    [402, '余额或额度不足'],
    [403, '访问被拒绝'],
    [404, '/audio/transcriptions'],
    [429, '额度不足'],
  ])('explains ASR HTTP %i without disclosing the key', async (status, expected) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: { message: 'provider says test-secret, test-secret' } }), { status })));

    const error = await transcribeAudio('UklGRg==').then(
      () => { throw new Error('Expected transcription to fail'); },
      (cause: unknown) => cause as Error,
    );
    expect(error.message).toContain(expected);
    expect(error.message).not.toContain('test-secret');
  });

  it('reports a network connection failure without exposing low-level fetch errors', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } })));

    await expect(testLlm()).rejects.toThrow('服务拒绝连接');
  });
});

describe('streamPracticeAnswer', () => {
  it('uses the server model without exposing the saved API key in platform mode', async () => {
    vi.mocked(billingConfigured).mockReturnValue(true);
    vi.mocked(paidProviderRoute).mockReturnValue({ url: 'https://coach.example/v1/provider/chat/interview', headers: { Authorization: 'Bearer account-token' } });
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ choices: [{ message: { content: '平台回答' } }] }), {
      headers: { 'content-type': 'application/json' },
    }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(streamPracticeAnswer(session, '问题', undefined, 'standard', new AbortController().signal, vi.fn())).resolves.toBe('平台回答');
    expect(fetchMock.mock.calls[0][0]).toBe('https://coach.example/v1/provider/chat/interview');
    expect((fetchMock.mock.calls[0][1] as RequestInit).headers).not.toHaveProperty('Authorization', 'Bearer test-secret');
    expect(authorizeOwnModel).not.toHaveBeenCalled();
  });

  it('authorizes a custom answer before calling the saved provider directly', async () => {
    vi.mocked(billingConfigured).mockReturnValue(true);
    vi.mocked(getSettings).mockReturnValue({ ...settings, llmProviderMode: 'custom' });
    vi.mocked(getResume).mockReturnValue(importedResume);
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ choices: [{ message: { content: '自有回答' } }] }), {
      headers: { 'content-type': 'application/json' },
    }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(streamPracticeAnswer(session, '问题', undefined, 'resume', new AbortController().signal, vi.fn())).resolves.toBe('自有回答');
    expect(authorizeOwnModel).toHaveBeenCalledWith('interview');
    expect(fetchMock.mock.calls[0][0]).toBe('https://relay.example/openai/v1/chat/completions');
    expect((fetchMock.mock.calls[0][1] as RequestInit).headers).toMatchObject({ Authorization: 'Bearer test-secret' });
    expect(paidProviderRoute).not.toHaveBeenCalled();
  });

  it('does not contact the custom provider when server authorization fails', async () => {
    vi.mocked(billingConfigured).mockReturnValue(true);
    vi.mocked(getSettings).mockReturnValue({ ...settings, llmProviderMode: 'custom' });
    vi.mocked(authorizeOwnModel).mockRejectedValueOnce(new Error('当前没有有效的面试计时会话'));
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await expect(streamPracticeAnswer(session, '问题', undefined, 'standard', new AbortController().signal, vi.fn()))
      .rejects.toThrow('当前没有有效的面试计时会话');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('streams UTF-8 SSE deltas split across network chunks and uses the saved relay config', async () => {
    const source = 'data: {"choices":[{"delta":{"content":"你好"}}]}\r\n\r\ndata: {"choices":[{"delta":{"content":"，世界"}}]}\r\n\r\ndata: [DONE]\r\n\r\n';
    const bytes = new TextEncoder().encode(source);
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let offset = 0; offset < bytes.length; offset += 7) controller.enqueue(bytes.slice(offset, offset + 7));
        controller.close();
      },
    });
    const fetchMock = vi.fn().mockResolvedValue(new Response(body, { headers: { 'content-type': 'text/event-stream' } }));
    vi.stubGlobal('fetch', fetchMock);
    const onDelta = vi.fn();

    await expect(streamPracticeAnswer(session, '介绍一下 React', undefined, 'standard', new AbortController().signal, onDelta)).resolves.toBe('你好，世界');
    expect(onDelta.mock.calls.map(([part]) => part)).toEqual(['你好', '，世界']);
    expect(fetchMock.mock.calls[0][0]).toBe('https://relay.example/openai/v1/chat/completions');
    const request = fetchMock.mock.calls[0][1] as RequestInit;
    expect(request.headers).toMatchObject({ Authorization: 'Bearer test-secret', Accept: 'text/event-stream' });
    expect(JSON.parse(request.body as string)).toMatchObject({ model: 'deepseek-chat', stream: true });
  });

  it('accepts a relay that returns a complete JSON response despite stream:true', async () => {
    const body = { choices: [{ message: { content: '参考答案' } }] };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } })));
    const onDelta = vi.fn();

    await expect(streamPracticeAnswer(session, '请回答', undefined, 'standard', new AbortController().signal, onDelta)).resolves.toBe('参考答案');
    expect(onDelta).toHaveBeenCalledWith('参考答案');
  });

  it('omits the saved resume entirely in standard mode', async () => {
    vi.mocked(getResume).mockReturnValue(importedResume);
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ choices: [{ message: { content: '普通回答' } }] }), {
      headers: { 'content-type': 'application/json' },
    }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(streamPracticeAnswer(session, '请介绍 React', undefined, 'standard', new AbortController().signal, vi.fn())).resolves.toBe('普通回答');
    expect(getResume).not.toHaveBeenCalled();
    const messages = JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string).messages as { content: string }[];
    expect(JSON.stringify(messages)).not.toContain('私有技能标记');
    expect(JSON.stringify(messages)).not.toContain('简历');
  });

  it('includes the imported resume only in resume mode', async () => {
    vi.mocked(getResume).mockReturnValue(importedResume);
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ choices: [{ message: { content: '简历回答' } }] }), {
      headers: { 'content-type': 'application/json' },
    }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(streamPracticeAnswer(session, '请介绍私有技能标记', undefined, 'resume', new AbortController().signal, vi.fn())).resolves.toBe('简历回答');
    expect(getResume).toHaveBeenCalledOnce();
    const messages = JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string).messages as { content: string }[];
    expect(messages[1].content).toContain('简历摘要');
    expect(messages[1].content).toContain('私有技能标记');
  });

  it('selects matching project facts without sending unrelated resume entries or raw text', async () => {
    vi.mocked(getResume).mockReturnValue({
      ...importedResume,
      text: '原始简历中的联系方式和其他私人资料',
      profile: {
        skills: ['Redis', 'Vue'],
        projects: ['培训平台：负责课程列表', '订单系统：负责库存扣减，使用 Redis 防超卖'],
        experience: ['曾在某科技公司实习'],
      },
    });
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ choices: [{ message: { content: '项目回答' } }] }), {
      headers: { 'content-type': 'application/json' },
    }));
    vi.stubGlobal('fetch', fetchMock);

    await streamPracticeAnswer(session, '你在订单系统中如何处理库存扣减？', undefined, 'resume', new AbortController().signal, vi.fn());
    const messages = JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string).messages as { content: string }[];
    expect(messages[1].content).toContain('[项目2] 订单系统：负责库存扣减，使用 Redis 防超卖');
    expect(messages[1].content).not.toContain('培训平台');
    expect(messages[1].content).not.toContain('曾在某科技公司实习');
    expect(messages[1].content).not.toContain('原始简历中的联系方式');
    expect(messages[0].content).toContain('简历依据：');
    expect(messages[0].content).toContain('待确认：');
  });

  it('uses only matching skills for a general technical question', async () => {
    vi.mocked(getResume).mockReturnValue({
      ...importedResume,
      profile: {
        skills: ['React', 'Redis', 'Python'],
        projects: ['React 管理后台：负责审批流'],
        experience: ['前端工程师：负责团队管理'],
      },
    });
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ choices: [{ message: { content: '技术回答' } }] }), {
      headers: { 'content-type': 'application/json' },
    }));
    vi.stubGlobal('fetch', fetchMock);

    await streamPracticeAnswer(session, 'React Hooks 为什么需要遵循调用顺序？', undefined, 'resume', new AbortController().signal, vi.fn());
    const messages = JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string).messages as { content: string }[];
    expect(messages[1].content).toContain('[技能1] React');
    expect(messages[1].content).not.toContain('[技能2] Redis');
    expect(messages[1].content).not.toContain('React 管理后台');
    expect(messages[1].content).not.toContain('团队管理');
    expect(messages[0].content).toContain('通用技术题');
  });

  it('does not substitute an unrelated project when asked about an unlisted one', async () => {
    vi.mocked(getResume).mockReturnValue({
      ...importedResume,
      profile: { skills: ['Vue'], projects: ['订单系统：承担后端开发职责'], experience: [] },
    });
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ choices: [{ message: { content: '待确认' } }] }), {
      headers: { 'content-type': 'application/json' },
    }));
    vi.stubGlobal('fetch', fetchMock);

    await streamPracticeAnswer(session, '你在支付项目中承担了什么职责？', undefined, 'resume', new AbortController().signal, vi.fn());
    const messages = JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string).messages as { content: string }[];
    expect(messages[1].content).toContain('无相关事实');
    expect(messages[1].content).not.toContain('订单系统');
    expect(messages[0].content).toContain('不得编造项目');
    expect(messages[0].content).toContain('待确认：');
  });

  it('uses the named project and a STAR strategy for a conflict in that project', async () => {
    vi.mocked(getResume).mockReturnValue({
      ...importedResume,
      profile: {
        skills: [],
        projects: ['订单项目：协调团队冲突', '支付项目：推动支付流程中的分歧解决'],
        experience: [],
      },
    });
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ choices: [{ message: { content: '行为回答' } }] }), {
      headers: { 'content-type': 'application/json' },
    }));
    vi.stubGlobal('fetch', fetchMock);

    await streamPracticeAnswer(session, '你在支付项目中遇到冲突时如何协调团队？', undefined, 'resume', new AbortController().signal, vi.fn());
    const messages = JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string).messages as { content: string }[];
    expect(messages[0].content).toContain('情境、任务、行动、结果');
    expect(messages[1].content).toContain('[项目2] 支付项目');
    expect(messages[1].content).not.toContain('订单项目');
  });

  it('treats high-concurrency pressure in a named project as a technical project question', async () => {
    vi.mocked(getResume).mockReturnValue({
      ...importedResume,
      profile: { skills: [], projects: ['订单系统：负责高并发下的库存扣减'], experience: [] },
    });
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ choices: [{ message: { content: '项目回答' } }] }), {
      headers: { 'content-type': 'application/json' },
    }));
    vi.stubGlobal('fetch', fetchMock);

    await streamPracticeAnswer(session, '你在订单系统中如何处理高并发压力？', undefined, 'resume', new AbortController().signal, vi.fn());
    const messages = JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string).messages as { content: string }[];
    expect(messages[0].content).toContain('项目追问');
    expect(messages[0].content).not.toContain('行为题');
    expect(messages[1].content).toContain('[项目1] 订单系统');
  });

  it('labels extracted resume entries as unverified source material', async () => {
    vi.mocked(getResume).mockReturnValue({
      ...importedResume,
      profile: { skills: [], projects: ['支付项目：负责支付流程'], experience: [] },
    });
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ choices: [{ message: { content: '项目回答' } }] }), {
      headers: { 'content-type': 'application/json' },
    }));
    vi.stubGlobal('fetch', fetchMock);

    await streamPracticeAnswer(session, '你在支付项目中负责什么？', undefined, 'resume', new AbortController().signal, vi.fn());
    const messages = JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string).messages as { content: string }[];
    expect(messages[1].content).toContain('自动提取的相关条目，未经本人核验');
    expect(messages[0].content).toContain('只能称为“简历记载”');
    expect(messages[0].content).not.toContain('已确认的个人事实');
  });

  it('does not confuse Java with JavaScript when selecting skills', async () => {
    vi.mocked(getResume).mockReturnValue({
      ...importedResume,
      profile: { skills: ['JavaScript', 'Java'], projects: [], experience: [] },
    });
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ choices: [{ message: { content: '技术回答' } }] }), {
      headers: { 'content-type': 'application/json' },
    }));
    vi.stubGlobal('fetch', fetchMock);

    await streamPracticeAnswer(session, 'Java 中 JVM 如何管理内存？', undefined, 'resume', new AbortController().signal, vi.fn());
    const messages = JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string).messages as { content: string }[];
    expect(messages[1].content).toContain('[技能2] Java');
    expect(messages[1].content).not.toContain('[技能1] JavaScript');
  });

  it('supplies a small project sample for an open-ended project question', async () => {
    vi.mocked(getResume).mockReturnValue({
      ...importedResume,
      profile: {
        skills: [],
        projects: ['订单系统：负责库存扣减', '课程平台：负责课程列表', '客服系统：负责工单流转'],
        experience: [],
      },
    });
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ choices: [{ message: { content: '项目回答' } }] }), {
      headers: { 'content-type': 'application/json' },
    }));
    vi.stubGlobal('fetch', fetchMock);

    await streamPracticeAnswer(session, '请介绍一下你做过的项目', undefined, 'resume', new AbortController().signal, vi.fn());
    const messages = JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string).messages as { content: string }[];
    expect(messages[1].content).toContain('[项目1] 订单系统');
    expect(messages[1].content).toContain('[项目2] 课程平台');
    expect(messages[1].content).not.toContain('客服系统');
  });

  it('uses bounded resume facts and role requirements for a general self-introduction', async () => {
    vi.mocked(getResume).mockReturnValue({
      ...importedResume,
      profile: {
        skills: ['React', 'TypeScript', 'Redis'],
        projects: ['审批平台：负责前端交互', '客服系统：负责工单流转'],
        experience: ['前端工程师：负责组件开发', '实习生：参与页面维护', '运营专员：负责日报'],
      },
    });
    const withJobRequirements: Session = {
      ...session,
      jobRequirements: '负责前端页面开发\n熟悉团队协作与代码评审\n工作地点与联系方式',
    };
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ choices: [{ message: { content: '自我介绍' } }] }), {
      headers: { 'content-type': 'application/json' },
    }));
    vi.stubGlobal('fetch', fetchMock);

    await streamPracticeAnswer(withJobRequirements, '请介绍一下你自己', undefined, 'resume', new AbortController().signal, vi.fn());
    const messages = JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string).messages as { content: string }[];
    expect(messages[1].content).toContain('[经历1] 前端工程师');
    expect(messages[1].content).toContain('[经历2] 实习生');
    expect(messages[1].content).toContain('[项目1] 审批平台');
    expect(messages[1].content).toContain('[技能1] React');
    expect(messages[1].content).toContain('负责前端页面开发');
    expect(messages[1].content).toContain('熟悉团队协作与代码评审');
    expect(messages[1].content).not.toContain('运营专员');
    expect(messages[1].content).not.toContain('客服系统');
    expect(messages[1].content).not.toContain('工作地点与联系方式');
  });

  it.each([
    ['请介绍一下你做过的项目', '[项目1] 审批平台'],
    ['你做过哪些项目？', '[项目1] 审批平台'],
    ['请介绍一下你的工作经历', '[经历1] 前端工程师'],
    ['请做个自我介绍', '[经历1] 前端工程师'],
  ])('supplies a small general background sample for %s', async (question, expected) => {
    vi.mocked(getResume).mockReturnValue({
      ...importedResume,
      profile: {
        skills: [], projects: ['审批平台：负责前端交互'], experience: ['前端工程师：负责组件开发'],
      },
    });
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ choices: [{ message: { content: '背景回答' } }] }), {
      headers: { 'content-type': 'application/json' },
    }));
    vi.stubGlobal('fetch', fetchMock);

    await streamPracticeAnswer(session, question, undefined, 'resume', new AbortController().signal, vi.fn());
    const messages = JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string).messages as { content: string }[];
    expect(messages[1].content).toContain(expected);
  });

  it('uses directly matching facts and a STAR strategy for behavioral questions', async () => {
    vi.mocked(getResume).mockReturnValue({
      ...importedResume,
      profile: {
        skills: [],
        projects: [],
        experience: ['在实习中协调团队分歧，推动需求确认', '在运营岗位负责日报整理'],
      },
    });
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ choices: [{ message: { content: '行为回答' } }] }), {
      headers: { 'content-type': 'application/json' },
    }));
    vi.stubGlobal('fetch', fetchMock);

    await streamPracticeAnswer(session, '团队出现分歧时你如何协调？', undefined, 'resume', new AbortController().signal, vi.fn());
    const messages = JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string).messages as { content: string }[];
    expect(messages[1].content).toContain('[经历1] 在实习中协调团队分歧');
    expect(messages[1].content).not.toContain('日报整理');
    expect(messages[0].content).toContain('情境、任务、行动、结果');
  });

  it('includes only relevant bounded job requirements', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ choices: [{ message: { content: '岗位回答' } }] }), {
      headers: { 'content-type': 'application/json' },
    }));
    vi.stubGlobal('fetch', fetchMock);
    const withJobRequirements: Session = {
      ...session,
      jobRequirements: `熟悉 React Hooks 与组件性能优化\n熟悉 Python 数据管道开发\n${'React 经验和项目成果请补充'.repeat(40)}\n工作地点与个人联系方式`,
    };

    await streamPracticeAnswer(withJobRequirements, 'React Hooks 为什么需要固定调用顺序？', undefined, 'standard', new AbortController().signal, vi.fn());
    const messages = JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string).messages as { content: string }[];
    expect(messages[1].content).toContain('岗位：前端开发');
    expect(messages[1].content).toContain('熟悉 React Hooks 与组件性能优化');
    expect(messages[1].content).not.toContain('Python 数据管道');
    expect(messages[1].content).not.toContain('工作地点与个人联系方式');
    expect(messages[1].content.length).toBeLessThan(1500);
    expect(messages[0].content).toContain('岗位要求不能证明个人经历');
  });

  it('keeps only a bounded recent conversation for a project follow-up', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ choices: [{ message: { content: '回答' } }] }), {
      headers: { 'content-type': 'application/json' },
    }));
    vi.stubGlobal('fetch', fetchMock);
    const withHistory: Session = {
      ...session,
      utterances: Array.from({ length: 12 }, (_, index) => ({
        id: String(index), sessionId: session.id, role: 'interviewer',
        content: `第${index}条：${'补充'.repeat(150)}`, startMs: index * 1000, endMs: index * 1000 + 500, createdAt: index,
      })),
    };

    await streamPracticeAnswer(withHistory, '你在订单系统中如何设计缓存？', '额外信息'.repeat(200), 'standard', new AbortController().signal, vi.fn());
    const messages = JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string).messages as { content: string }[];
    expect(messages[1].content).not.toContain('第0条');
    expect(messages[1].content).toContain('第11条');
    expect(messages[1].content).toContain('当前问题：你在订单系统中如何设计缓存？');
    expect(messages[1].content.length).toBeLessThan(3400);
  });

  it('omits unrelated recent conversation from an independent technical question', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ choices: [{ message: { content: '技术回答' } }] }), {
      headers: { 'content-type': 'application/json' },
    }));
    vi.stubGlobal('fetch', fetchMock);
    const withHistory: Session = {
      ...session,
      utterances: [{
        id: 'older', sessionId: session.id, role: 'self', content: '我昨晚睡眠不好',
        startMs: 0, endMs: 1000, createdAt: 0,
      }],
    };

    await streamPracticeAnswer(withHistory, '线程池应该如何配置参数？', undefined, 'standard', new AbortController().signal, vi.fn());
    const messages = JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string).messages as { content: string }[];
    expect(messages[1].content).toContain('最近对话：\n无');
    expect(messages[1].content).not.toContain('我昨晚睡眠不好');
  });

  it('retains a short recent dialogue for a contextual technical follow-up', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ choices: [{ message: { content: '追问回答' } }] }), {
      headers: { 'content-type': 'application/json' },
    }));
    vi.stubGlobal('fetch', fetchMock);
    const withHistory: Session = {
      ...session,
      utterances: Array.from({ length: 5 }, (_, index) => ({
        id: String(index), sessionId: session.id, role: index % 2 ? 'self' : 'interviewer',
        content: `第${index}条缓存讨论`, startMs: index * 1000, endMs: index * 1000 + 500, createdAt: index,
      })),
    };

    await streamPracticeAnswer(withHistory, '刚才提到 Redis，为什么需要防止缓存穿透？', undefined, 'standard', new AbortController().signal, vi.fn());
    const messages = JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string).messages as { content: string }[];
    expect(messages[1].content).toContain('第4条缓存讨论');
    expect(messages[1].content).not.toContain('第0条缓存讨论');
  });

  it('applies the saved answer format, language, and user instructions', async () => {
    vi.mocked(getSettings).mockReturnValue({
      ...settings,
      language: 'en',
      answerFormat: 'code',
      programmingLanguage: 'Java',
      customPrompt: '优先解释并发边界',
    });
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ choices: [{ message: { content: 'answer' } }] }), {
      headers: { 'content-type': 'application/json' },
    }));
    vi.stubGlobal('fetch', fetchMock);

    await streamPracticeAnswer(session, 'Explain locks', undefined, 'standard', new AbortController().signal, vi.fn());
    const messages = JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string).messages as { content: string }[];
    expect(messages[0].content).toContain('使用英文回答');
    expect(messages[0].content).toContain('代码示例');
    expect(messages[1].content).toContain('编程语言：Java');
    expect(messages[1].content).toContain('优先解释并发边界');
  });

  it('explains that a resume is required for resume mode', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await expect(streamPracticeAnswer(session, '请介绍 React', undefined, 'resume', new AbortController().signal, vi.fn()))
      .rejects.toThrow('请先导入简历');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('redacts the saved key from errors sent inside the SSE stream', async () => {
    const response = new Response('data: {"error":{"message":"test-secret is invalid: test-secret"}}\n\n', {
      headers: { 'content-type': 'text/event-stream' },
    });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));

    const error = await streamPracticeAnswer(session, '请回答', undefined, 'standard', new AbortController().signal, vi.fn())
      .then(() => { throw new Error('Expected stream error'); }, (reason: unknown) => reason as Error);
    expect(error.message).toContain('[密钥已隐藏]');
    expect(error.message).not.toContain('test-secret');
  });

  it('stops emitting deltas after cancellation', async () => {
    const response = new Response('data: {"choices":[{"delta":{"content":"第一段"}}]}\n\ndata: {"choices":[{"delta":{"content":"第二段"}}]}\n\n', {
      headers: { 'content-type': 'text/event-stream' },
    });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));
    const controller = new AbortController();
    const onDelta = vi.fn(() => controller.abort());

    await expect(streamPracticeAnswer(session, '请回答', undefined, 'standard', controller.signal, onDelta)).rejects.toMatchObject({ name: 'AbortError' });
    expect(onDelta).toHaveBeenCalledTimes(1);
  });

  it('reports a stalled model connection as a timeout without emitting an answer', async () => {
    vi.useFakeTimers();
    try {
      const fetchMock = vi.fn((_url: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
      }));
      vi.stubGlobal('fetch', fetchMock);
      const onDelta = vi.fn();
      const result = expect(streamPracticeAnswer(session, '请回答', undefined, 'standard', new AbortController().signal, onDelta))
        .rejects.toThrow('模型请求超时');

      await vi.advanceTimersByTimeAsync(120000);
      await result;
      expect(onDelta).not.toHaveBeenCalled();
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
