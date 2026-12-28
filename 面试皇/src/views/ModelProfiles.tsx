import { useEffect, useState } from 'react';
import { Check, Plus, RefreshCw, Trash2 } from 'lucide-react';
import type { ModelProfile, ModelProfileState } from '../../shared/modelProfiles';
import { useWorkspaceApi } from '../useWorkspace';
import { errorMessage, useCoachStore } from '../state';
import { Spinner } from '../ui';
import '../model-profiles.css';

export interface ModelProfilesProps {
  disabled: boolean;
  onApplied: (state: ModelProfileState) => void;
}

export function ModelProfiles({ disabled, onApplied }: ModelProfilesProps) {
  const coach = useWorkspaceApi();
  const notify = useCoachStore((state) => state.notify);
  const [profiles, setProfiles] = useState<ModelProfile[]>([]);
  const [name, setName] = useState('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function load() {
    setLoading(true);
    try { setProfiles(await coach.listModelProfiles()); setError(null); }
    catch (cause) { setError(errorMessage(cause)); }
    finally { setLoading(false); }
  }

  useEffect(() => { void load(); }, []);

  async function save() {
    if (!name.trim()) return notify('请填写配置名称', true);
    setBusy(true); setError(null);
    try {
      const profile = await coach.saveModelProfile(name.trim());
      setProfiles((current) => [profile, ...current]);
      setName('');
      notify('模型配置已保存');
    } catch (cause) { setError(errorMessage(cause)); }
    finally { setBusy(false); }
  }

  async function apply(profile: ModelProfile) {
    if (disabled || busy) return;
    if (!window.confirm(`切换到“${profile.name}”会替换当前模型地址、模型名称、视觉模型和本机语言模型密钥，是否继续？`)) return;
    setBusy(true); setError(null);
    try {
      onApplied(await coach.applyModelProfile(profile.id));
      notify(`已切换到模型配置“${profile.name}”`);
    } catch (cause) { setError(errorMessage(cause)); }
    finally { setBusy(false); }
  }

  async function remove(profile: ModelProfile) {
    if (disabled || busy) return;
    if (!window.confirm(`确定删除模型配置“${profile.name}”吗？`)) return;
    setBusy(true); setError(null);
    try {
      await coach.deleteModelProfile(profile.id);
      setProfiles((current) => current.filter((item) => item.id !== profile.id));
      notify('模型配置已删除');
    } catch (cause) { setError(errorMessage(cause)); }
    finally { setBusy(false); }
  }

  return <section className="panel model-profiles" aria-label="本地模型配置">
    <div className="panel-head"><div><h2>本地模型配置</h2><p className="model-profiles-help">保存当前语言模型地址、模型名、视觉模型和本机密钥的加密快照。切换不会改变其他设置。</p></div><button type="button" className="button ghost icon-only" title="刷新配置" aria-label="刷新配置" disabled={busy} onClick={() => void load()}><RefreshCw size={15} /></button></div>
    <div className="model-profiles-body">
      {error && <div className="callout error" role="alert">{error}</div>}
      <div className="model-profile-save"><input value={name} maxLength={80} onChange={(event) => setName(event.target.value)} placeholder="例如：公司模型 / 本地模型" aria-label="新配置名称" disabled={disabled || busy} /><button type="button" className="button secondary" disabled={disabled || busy || !name.trim()} onClick={() => void save()}>{busy ? <Spinner label="保存中" /> : <><Plus size={14} />保存当前配置</>}</button></div>
      {loading ? <div className="model-profiles-loading"><Spinner label="正在读取配置" /></div> : profiles.length ? <div className="model-profile-list">{profiles.map((profile) => <article className="model-profile-item" key={profile.id}><div className="model-profile-main"><div className="model-profile-title"><strong>{profile.name}</strong>{profile.hasKey && <span className="pill green"><Check size={11} />已保存密钥</span>}</div><span className="model-profile-detail">{profile.llmModel || '未填写模型'} · {profile.llmBaseUrl || '未填写地址'}</span>{profile.visionModel && <span className="model-profile-detail">视觉模型：{profile.visionModel}</span>}</div><div className="model-profile-actions"><button type="button" className="button secondary small" disabled={disabled || busy} onClick={() => void apply(profile)}>切换</button><button type="button" className="button ghost icon-only small danger-text" title={`删除${profile.name}`} aria-label={`删除${profile.name}`} disabled={disabled || busy} onClick={() => void remove(profile)}><Trash2 size={14} /></button></div></article>)}</div> : <p className="model-profiles-empty">还没有保存的模型配置。先在上方填写名称，保存当前设置。</p>}
      <p className="field-hint">密钥只保存为当前 Windows 用户的安全存储密文，不会显示或返回密钥原文。</p>
    </div>
  </section>;
}
