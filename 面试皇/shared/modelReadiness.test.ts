import { describe, it, expect } from 'vitest';
import type { Bootstrap } from './contracts';
import { isAnswerReady } from './modelReadiness';

describe('model and question selection',()=>{
  const bootstrap = {settings:{llmProviderMode:'custom',llmBaseUrl:'https://example.com/v1',llmModel:'text',visionModel:'vision'},keyStatus:{llm:true}} as Bootstrap;
  const account = {configured:true,account:null,capabilities:{llm:false,asr:true}};
  it('does not disable configured user models when platform model is unavailable',()=>{
    expect(isAnswerReady(bootstrap,account)).toBe(true);
    expect(isAnswerReady({...bootstrap,settings:{...bootstrap.settings,llmProviderMode:'platform'}},account)).toBe(false);
    expect(isAnswerReady({...bootstrap,settings:{...bootstrap.settings,llmModel:''}},account,true)).toBe(true);
    expect(isAnswerReady({...bootstrap,keyStatus:{...bootstrap.keyStatus,llm:false}},account)).toBe(false);
  });

});
