import type { CoachAPI } from '../shared/contracts';

// A continuation created for account A must never send a new IPC request as B.
export function scopeWorkspaceApi(api: CoachAPI, isCurrent: () => boolean): CoachAPI {
  // contextBridge freezes its API; proxy an empty facade rather than that object.
  return new Proxy({} as CoachAPI, {
    get(_target, key: keyof CoachAPI) {
      const method = api[key] as (...args: unknown[]) => unknown;
      if (typeof key === 'string' && key.startsWith('on')) {
        return (listener: (...args: unknown[]) => void) => method((...args: unknown[]) => {
          if (isCurrent()) listener(...args);
        });
      }
      return async (...args: unknown[]) => {
        if (!isCurrent()) throw new Error('账户已切换，操作已取消');
        const result = await method(...args);
        if (!isCurrent()) throw new Error('账户已切换，操作已取消');
        return result;
      };
    },
  });
}
