import { describe, expect, it, vi } from 'vitest';
import type { CoachAPI } from '../shared/contracts';
import { scopeWorkspaceApi } from './workspaceGuard';

describe('renderer account continuations', () => {
  it('discards an old response and blocks subsequent IPC after account change', async () => {
    let current = true;
    let complete!: (value: string) => void;
    const getSession = vi.fn(() => new Promise(resolve => { complete = resolve; }));
    const api = scopeWorkspaceApi(Object.freeze({ getSession }) as unknown as CoachAPI, () => current);
    const pending = api.getSession('account-a-session');
    const discarded = expect(pending).rejects.toThrow('账户已切换');
    current = false;
    complete('private response');
    await discarded;
    await expect(api.getSession('account-b-session')).rejects.toThrow('账户已切换');
    expect(getSession).toHaveBeenCalledOnce();
  });
});
