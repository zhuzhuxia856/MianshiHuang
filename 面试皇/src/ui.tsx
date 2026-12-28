import type { ReactNode } from 'react';
import { AlertCircle, CheckCircle2, X } from 'lucide-react';
import { useCoachStore } from './state';

export function PageHeading({ title, description, actions }: { title: string; description?: string; actions?: ReactNode }) {
  return <div className="page-heading"><div><h1>{title}</h1>{description && <p>{description}</p>}</div>{actions && <div className="heading-actions">{actions}</div>}</div>;
}

export function EmptyState({ icon, title, description, action }: { icon: ReactNode; title: string; description?: string; action?: ReactNode }) {
  return <div className="empty-state">{icon}<strong>{title}</strong>{description && <p>{description}</p>}{action}</div>;
}

export function Spinner({ label = '加载中' }: { label?: string }) {
  return <span className="row"><span className="spinner" aria-hidden="true" /><span>{label}</span></span>;
}

export function Toast() {
  const notice = useCoachStore((state) => state.notice);
  const dismiss = useCoachStore((state) => state.dismissNotice);
  if (!notice) return null;
  return <div className={`toast ${notice.error ? 'error' : ''}`} role="status">
    {notice.error ? <AlertCircle size={16} /> : <CheckCircle2 size={16} />}
    <span>{notice.text}</span>
    <button type="button" aria-label="关闭提示" onClick={dismiss}><X size={14} /></button>
  </div>;
}
