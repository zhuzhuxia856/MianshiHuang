export class EmailAuthError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly retryAfterSeconds?: number) {
    super(message);
  }
}

export function normalizeEmail(value: unknown): string {
  if (typeof value !== 'string' || value.length > 254) throw new EmailAuthError(400, 'VALIDATION_ERROR', '请输入有效邮箱地址');
  const email = value.trim().toLowerCase();
  // One mailbox only. Quoted addresses, comments and display names are not login IDs.
  const [local, domain, extra] = email.split('@');
  if (extra !== undefined || !local || local.length > 64 || !domain || domain.length > 253 ||
    !/^[a-z0-9!#$%&'*+/=?^_`{|}~.-]+$/.test(local) || local.startsWith('.') || local.endsWith('.') || local.includes('..') ||
    !domain.includes('.') || !domain.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) {
    throw new EmailAuthError(400, 'VALIDATION_ERROR', '请输入有效邮箱地址');
  }
  return email;
}

export function validatedPassword(value: unknown): string {
  if (typeof value !== 'string' || value.length > 256 || [...value].length < 10 || [...value].length > 128 ||
    !value.trim() || Buffer.byteLength(value, 'utf8') > 512) {
    throw new EmailAuthError(400, 'VALIDATION_ERROR', '密码应为 10～128 个字符，不能全部为空白');
  }
  return value;
}

export type EmailPurpose = 'register' | 'reset_password';
export function validatedPurpose(value: unknown): EmailPurpose {
  if (value !== 'register' && value !== 'reset_password') throw new EmailAuthError(400, 'VALIDATION_ERROR', '验证码用途无效');
  return value;
}
