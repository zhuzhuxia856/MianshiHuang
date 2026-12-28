import type { Settings } from './contracts';

export type ReasoningEffort = 'default' | 'low' | 'medium' | 'high';
export type ReasoningRequestOptions = { reasoning_effort?: Exclude<ReasoningEffort, 'default'> };

/** Only explicitly requested deep reasoning adds a provider-specific request field. */
export function reasoningOptions(settings: Pick<Settings, 'reasoningEffort'>, deep: boolean): ReasoningRequestOptions {
  if (!deep || !settings.reasoningEffort || settings.reasoningEffort === 'default') return {};
  return { reasoning_effort: settings.reasoningEffort };
}
