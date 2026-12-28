import type { AccountStatus, Bootstrap } from './contracts';

export function isAnswerReady(
  { settings, keyStatus }: Pick<Bootstrap, 'settings' | 'keyStatus'>,
  account?: AccountStatus | null,
  vision = false,
): boolean {
  if (account?.configured && settings.llmProviderMode !== 'custom') return Boolean(account.capabilities?.llm);
  const model = (vision && settings.visionModel?.trim()) || settings.llmModel.trim();
  if (!model) return false;
  try {
    const url = new URL(settings.llmBaseUrl.trim());
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    return !url.search && !url.hash && !url.username && !url.password &&
      (url.protocol === 'https:' || (local && url.protocol === 'http:')) && (local || keyStatus.llm);
  } catch { return false; }
}
