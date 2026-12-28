import { useMemo } from 'react';
import { useCoachStore } from './state';
import { scopeWorkspaceApi } from './workspaceGuard';

export function useWorkspaceApi() {
  const epoch = useCoachStore(state => state.workspaceEpoch);
  return useMemo(() => scopeWorkspaceApi(window.coach,
    () => useCoachStore.getState().workspaceEpoch === epoch), [epoch]);
}

type State = ReturnType<typeof useCoachStore.getState>;
type ActionName = { [K in keyof State]: State[K] extends (...args: never[]) => unknown ? K : never }[keyof State];
export function useWorkspaceAction<K extends ActionName>(name: K): State[K] {
  const epoch = useCoachStore(state => state.workspaceEpoch);
  return useMemo(() => ((...args: unknown[]) => {
    const state = useCoachStore.getState();
    if (state.workspaceEpoch === epoch) (state[name] as (...values: unknown[]) => unknown)(...args);
  }) as State[K], [epoch, name]);
}
