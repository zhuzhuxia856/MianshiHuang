export const SESSION_EXPIRED_EVENT = 'coach:admin-session-expired';

export async function api<T>(path: string, options?: RequestInit): Promise<T> {
  const response = await fetch(path, { credentials: 'same-origin', cache: 'no-store', ...options,
    headers: options?.body ? { 'Content-Type': 'application/json', ...options.headers } : options?.headers });
  const body = await response.json().catch(() => ({})) as T & { error?: string };
  if (!response.ok) {
    if (response.status === 401 && path !== '/admin/api/login') window.dispatchEvent(new Event(SESSION_EXPIRED_EVENT));
    throw new Error(body.error || '请求失败 (' + response.status + ')');
  }
  return body;
}
