import { FormEvent, useCallback, useEffect, useState } from 'react';
import { Check, Loader2, Plus, Radio, Save, Search, Send, Trash2, Users } from 'lucide-react';

const PAIRS = ['GBP/USD', 'EUR/USD', 'USD/JPY', 'USD/CHF', 'AUD/USD', 'USD/CAD', 'EUR/GBP', 'EUR/JPY'];

interface SignalMember {
  number: string;
  name: string;
  mode: 'all' | 'both' | 'strong' | 'batch';
  enabled: boolean;
}

interface MemberDelivery {
  at: string;
  ok: boolean;
  detail: string;
  kind: string;
}

interface SignalSettingsData {
  enabled: boolean;
  activePair: string;
  caption: string;
  targetInput: string;
  resolvedJid: string;
  targetType: 'channel' | 'group';
  targetName: string;
  interval: '1m' | '5m';
  confidenceThreshold: number;
  payoutPct: number;
  cooldownMinutes: number;
  maxSignalsPerMinute: number;
  members: SignalMember[];
  strongThreshold: number;
  memberBatchMinutes: number;
  memberBatchSize: number;
}

interface EnvStatusData {
  twelveDataConfigured: boolean;
  geminiConfigured?: boolean;
  rateLimitPerMin: number;
  dailySoftCap: number;
}

interface SchedulerData {
  running: boolean;
  enabled: boolean;
  activePair?: string;
  whatsappConnected: boolean;
  lastCycleAt: string | null;
  lastBroadcastAt: string | null;
}

export default function SignalsBroadcastSettings() {
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [resolving, setResolving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [message, setMessage] = useState<{ type: 'ok' | 'err' | 'info'; text: string } | null>(null);

  const [settings, setSettings] = useState<SignalSettingsData>({
    enabled: true,
    activePair: 'GBP/USD',
    caption: 'Powered By ZAID LTD.',
    targetInput: 'https://whatsapp.com/channel/0029VbDrzIw5K3zThk4N2u0A',
    resolvedJid: '',
    targetType: 'channel',
    targetName: 'ZAID Signals Channel',
    interval: '1m',
    confidenceThreshold: 0.66,
    payoutPct: 85,
    cooldownMinutes: 3,
    maxSignalsPerMinute: 1,
    members: [],
    strongThreshold: 0.7,
    memberBatchMinutes: 5,
    memberBatchSize: 2,
  });

  const [delivery, setDelivery] = useState<Record<string, MemberDelivery>>({});
  const [newNumber, setNewNumber] = useState('');
  const [newName, setNewName] = useState('');
  const [testingNumber, setTestingNumber] = useState<string | null>(null);

  const [envStatus, setEnvStatus] = useState<EnvStatusData>({
    twelveDataConfigured: false,
    rateLimitPerMin: 7,
    dailySoftCap: 800,
  });

  const [scheduler, setScheduler] = useState<SchedulerData>({
    running: false,
    enabled: true,
    activePair: 'GBP/USD',
    whatsappConnected: false,
    lastCycleAt: null,
    lastBroadcastAt: null,
  });

  const loadSettings = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch('/api/signals/settings');
      const data = await res.json();
      if (!res.ok || !data.success) {
        throw new Error(data.error || 'Could not load signal broadcast settings.');
      }
      if (data.settings) setSettings({ ...data.settings, members: data.settings.members || [] });
      if (data.envStatus) setEnvStatus(data.envStatus);
      if (data.scheduler) setScheduler(data.scheduler);
      if (data.delivery) setDelivery(data.delivery);
    } catch (err) {
      setMessage({ type: 'err', text: err instanceof Error ? err.message : 'Failed to load settings.' });
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadSettings();
  }, [loadSettings]);

  async function handleResolveTarget() {
    setResolving(true);
    setMessage(null);
    try {
      const res = await fetch('/api/signals/resolve-target', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ targetInput: settings.targetInput }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        throw new Error(data.error || 'Could not resolve target JID.');
      }
      setSettings((prev) => ({
        ...prev,
        targetInput: data.targetInput || prev.targetInput,
        resolvedJid: data.resolvedJid || prev.resolvedJid,
        targetType: data.targetType || prev.targetType,
        targetName: data.targetName || prev.targetName,
      }));
      setMessage({
        type: data.resolvedJid ? 'ok' : 'info',
        text: data.resolvedJid
          ? `Resolved ${data.targetType}: ${data.targetName || 'Target'} (${data.resolvedJid})`
          : data.warning || 'Saved target link; JID will resolve once WhatsApp connects.',
      });
    } catch (err) {
      setMessage({ type: 'err', text: err instanceof Error ? err.message : 'Target resolution failed.' });
    } finally {
      setResolving(false);
    }
  }

  async function handleSave(e: FormEvent) {
    e.preventDefault();
    setSaving(true);
    setMessage(null);
    try {
      const res = await fetch('/api/signals/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          enabled: settings.enabled,
          activePair: settings.activePair,
          caption: settings.caption,
          targetInput: settings.targetInput,
          interval: settings.interval,
          confidenceThreshold: settings.confidenceThreshold,
          payoutPct: settings.payoutPct,
          cooldownMinutes: settings.cooldownMinutes,
          members: settings.members,
          strongThreshold: settings.strongThreshold,
          memberBatchMinutes: settings.memberBatchMinutes,
          memberBatchSize: settings.memberBatchSize,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        throw new Error(data.error || 'Failed to save broadcast settings.');
      }
      if (data.settings) setSettings({ ...data.settings, members: data.settings.members || [] });
      if (data.envStatus) setEnvStatus(data.envStatus);
      if (data.scheduler) setScheduler(data.scheduler);
      if (data.delivery) setDelivery(data.delivery);
      setMessage({
        type: 'ok',
        text: data.settings?.enabled
          ? `Saved. Auto-broadcasting strong ${data.settings.activePair} signals to WhatsApp.`
          : 'Saved. Auto-broadcast is currently paused.',
      });
    } catch (err) {
      setMessage({ type: 'err', text: err instanceof Error ? err.message : 'Failed to save settings.' });
    } finally {
      setSaving(false);
    }
  }

  async function handleTestSend() {
    setTesting(true);
    setMessage(null);
    try {
      const res = await fetch('/api/signals/test-broadcast', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ symbol: settings.activePair }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        throw new Error(data.error || 'Could not send test signal.');
      }
      setMessage({ type: 'ok', text: `Test ${settings.activePair} signal delivered to ${data.targetJid}.` });
    } catch (err) {
      setMessage({ type: 'err', text: err instanceof Error ? err.message : 'Test send failed.' });
    } finally {
      setTesting(false);
    }
  }

  function updateMember(index: number, patch: Partial<SignalMember>) {
    setSettings((prev) => ({
      ...prev,
      members: prev.members.map((m, i) => (i === index ? { ...m, ...patch } : m)),
    }));
  }

  function addMember() {
    const digits = newNumber.replace(/\D/g, '');
    if (digits.length < 8) {
      setMessage({ type: 'err', text: 'Enter a full phone number with country code, e.g. 923479634416.' });
      return;
    }
    if (settings.members.some((m) => m.number === digits)) {
      setMessage({ type: 'err', text: 'That number is already a member.' });
      return;
    }
    setSettings((prev) => ({
      ...prev,
      members: [...prev.members, { number: digits, name: newName.trim(), mode: 'all', enabled: true }],
    }));
    setNewNumber('');
    setNewName('');
    setMessage({ type: 'info', text: 'Member added. Press Save Broadcast Settings to apply.' });
  }

  async function handleTestMember(number: string) {
    setTestingNumber(number);
    setMessage(null);
    try {
      const res = await fetch('/api/signals/members/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ number }),
      });
      const data = await res.json();
      if (data.delivery) setDelivery(data.delivery);
      if (!res.ok || !data.success) throw new Error(data.error || 'Test send failed.');
      setMessage({ type: 'ok', text: `Test signal sent to +${number}.` });
    } catch (err) {
      setMessage({ type: 'err', text: err instanceof Error ? err.message : 'Test send failed.' });
    } finally {
      setTestingNumber(null);
    }
  }

  if (loading) {
    return (
      <div className="studio-surface rounded-xl p-6 space-y-4">
        <div className="h-5 w-48 rounded bg-[var(--bg-well)] animate-pulse" />
        <div className="h-10 w-full rounded bg-[var(--bg-well)] animate-pulse" />
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div className="h-16 rounded bg-[var(--bg-well)] animate-pulse" />
          <div className="h-16 rounded bg-[var(--bg-well)] animate-pulse" />
        </div>
      </div>
    );
  }

  const previewExitLabel = settings.interval === '5m' ? '21:00:00' : '20:56:00';
  const previewEntryPrice = settings.activePair.includes('JPY') ? '154.250' : '1.26450';
  const previewExitPrice = settings.activePair.includes('JPY') ? '154.310' : '1.26512';

  return (
    <form onSubmit={handleSave} className="space-y-6">
      <div className="studio-surface rounded-xl p-6 space-y-5">
        <div className="flex flex-wrap items-start justify-between gap-4 border-b border-[var(--border-hairline)] pb-4">
          <div>
            <div className="flex items-center gap-2 text-xs text-[var(--ink-muted)] mb-1">
              <Radio className="w-3.5 h-3.5" aria-hidden="true" />
              <span>WhatsApp Channel Broadcast</span>
              <span aria-hidden="true">·</span>
              <span>{settings.enabled ? 'Auto-Broadcast Active' : 'Paused'}</span>
            </div>
            <h2 className="font-display text-lg font-semibold text-[var(--ink-primary)]">
              Auto Signals Configuration
            </h2>
            <p className="text-sm text-[var(--ink-secondary)] mt-1 max-w-2xl">
              Sends only strong high-confluence signals for the selected pair directly to your WhatsApp Channel.
              You can also change these live from chat using <code className="font-mono text-xs">.sigset</code> (Owner/Sudo).
            </p>
          </div>
          <label className="inline-flex items-center gap-2.5 cursor-pointer select-none shrink-0">
            <input
              type="checkbox"
              checked={settings.enabled}
              onChange={(e) => setSettings((prev) => ({ ...prev, enabled: e.target.checked }))}
              className="h-4 w-4 accent-[var(--accent-primary)] rounded"
            />
            <span className="text-sm font-medium text-[var(--ink-primary)] whitespace-nowrap">
              {settings.enabled ? 'Auto-Send Enabled' : 'Auto-Send Paused'}
            </span>
          </label>
        </div>

        <div className="space-y-2">
          <label htmlFor="sig-target-input" className="block text-sm font-medium text-[var(--ink-primary)]">
            Channel Link, <code className="font-mono text-xs">@newsletter</code> JID, or Group <code className="font-mono text-xs">@g.us</code> JID
          </label>
          <div className="flex flex-col sm:flex-row gap-2.5">
            <input
              id="sig-target-input"
              type="text"
              value={settings.targetInput}
              onChange={(e) => setSettings((prev) => ({ ...prev, targetInput: e.target.value }))}
              placeholder="https://whatsapp.com/channel/0029VbDrzIw5K3zThk4N2u0A"
              className="flex-1 h-10 px-3.5 rounded-lg text-sm font-mono swiss-input"
            />
            <button
              type="button"
              onClick={handleResolveTarget}
              disabled={resolving}
              className="h-10 px-4 rounded-lg text-sm swiss-btn-secondary inline-flex items-center justify-center gap-2 whitespace-nowrap shrink-0 cursor-pointer"
            >
              {resolving ? <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" /> : <Search className="w-4 h-4" aria-hidden="true" />}
              Resolve JID
            </button>
          </div>
          <div className="text-xs text-[var(--ink-muted)] flex flex-wrap items-center gap-2 pt-0.5">
            <span>Target: <strong className="font-medium text-[var(--ink-secondary)]">{settings.targetType === 'group' ? 'WhatsApp Group' : 'WhatsApp Channel'}</strong></span>
            <span aria-hidden="true">·</span>
            <span className="font-mono tabular-nums">
              JID: {settings.resolvedJid || 'Auto-resolves when connected'}
            </span>
            <span aria-hidden="true">·</span>
            <span>Session: {scheduler.whatsappConnected ? 'Connected' : 'Not Connected'}</span>
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-4 pt-2">
          <div className="space-y-1.5">
            <label htmlFor="sig-active-pair" className="block text-xs font-medium text-[var(--ink-secondary)]">
              Active Broadcast Pair
            </label>
            <select
              id="sig-active-pair"
              value={settings.activePair}
              onChange={(e) => setSettings((prev) => ({ ...prev, activePair: e.target.value }))}
              className="w-full h-10 px-3 rounded-lg text-sm font-mono swiss-input"
            >
              {PAIRS.map((p) => (
                <option key={p} value={p}>{p}</option>
              ))}
            </select>
          </div>

          <div className="space-y-1.5">
            <label htmlFor="sig-interval" className="block text-xs font-medium text-[var(--ink-secondary)]">
              Candle Interval
            </label>
            <select
              id="sig-interval"
              value={settings.interval}
              onChange={(e) => setSettings((prev) => ({ ...prev, interval: e.target.value === '5m' ? '5m' : '1m' }))}
              className="w-full h-10 px-3 rounded-lg text-sm swiss-input"
            >
              <option value="1m">1 Minute (1m)</option>
              <option value="5m">5 Minutes (5m)</option>
            </select>
          </div>

          <div className="space-y-1.5">
            <label htmlFor="sig-threshold" className="block text-xs font-medium text-[var(--ink-secondary)]">
              Min Confidence ({Math.round(settings.confidenceThreshold * 100)}%)
            </label>
            <input
              id="sig-threshold"
              type="number"
              min={52}
              max={92}
              step={1}
              value={Math.round(settings.confidenceThreshold * 100)}
              onChange={(e) =>
                setSettings((prev) => ({
                  ...prev,
                  confidenceThreshold: Math.min(0.92, Math.max(0.52, (Number(e.target.value) || 66) / 100)),
                }))
              }
              className="w-full h-10 px-3 rounded-lg text-sm font-mono tabular-nums swiss-input"
            />
          </div>

          <div className="space-y-1.5">
            <label htmlFor="sig-cooldown" className="block text-xs font-medium text-[var(--ink-secondary)]">
              Cooldown (min)
            </label>
            <input
              id="sig-cooldown"
              type="number"
              min={1}
              max={60}
              step={1}
              value={settings.cooldownMinutes}
              onChange={(e) =>
                setSettings((prev) => ({
                  ...prev,
                  cooldownMinutes: Math.min(60, Math.max(1, Number(e.target.value) || 3)),
                }))
              }
              className="w-full h-10 px-3 rounded-lg text-sm font-mono tabular-nums swiss-input"
            />
          </div>

          <div className="space-y-1.5">
            <label htmlFor="sig-payout" className="block text-xs font-medium text-[var(--ink-secondary)]">
              Simulated Payout (%)
            </label>
            <input
              id="sig-payout"
              type="number"
              min={50}
              max={99}
              step={1}
              value={settings.payoutPct}
              onChange={(e) =>
                setSettings((prev) => ({
                  ...prev,
                  payoutPct: Math.min(99, Math.max(50, Number(e.target.value) || 85)),
                }))
              }
              className="w-full h-10 px-3 rounded-lg text-sm font-mono tabular-nums swiss-input"
            />
          </div>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 pt-2 border-t border-[var(--border-hairline)]">
          <div className="lg:col-span-7 space-y-2">
            <label htmlFor="sig-caption" className="block text-xs font-medium text-[var(--ink-secondary)]">
              Short Signal Caption
            </label>
            <input
              id="sig-caption"
              type="text"
              maxLength={120}
              value={settings.caption}
              onChange={(e) => setSettings((prev) => ({ ...prev, caption: e.target.value }))}
              placeholder="Powered By ZAID LTD."
              className="w-full h-10 px-3.5 rounded-lg text-sm swiss-input"
            />
            <div className="flex flex-wrap items-center gap-2 text-xs text-[var(--ink-muted)] pt-1">
              <span>Twelve Data Key: {envStatus.twelveDataConfigured ? 'Configured' : 'Missing (Yahoo fallback active)'}</span>
              <span aria-hidden="true">·</span>
              <span>Rate Cap: {envStatus.rateLimitPerMin} req/min</span>
            </div>
          </div>

          <div className="lg:col-span-5 space-y-1.5">
            <p className="text-xs font-medium text-[var(--ink-secondary)]">Channel Message Preview</p>
            <pre className="rounded-lg bg-[var(--bg-well)] border border-[var(--border-hairline)] p-3.5 text-xs font-mono leading-relaxed text-[var(--ink-primary)] whitespace-pre-wrap tabular-nums">{`${settings.activePair} SIGNAL
🟢 UP
Entry: ${previewEntryPrice} (20:55:00)
Exit: ${previewExitPrice} (${previewExitLabel})
${settings.caption || 'Powered By ZAID LTD.'}`}</pre>
          </div>
        </div>

        {message && (
          <div
            className={`px-3.5 py-2.5 rounded-lg text-xs border ${
              message.type === 'ok'
                ? 'bg-[var(--accent-soft)] border-[var(--accent-primary)]/30 text-[var(--accent-text)]'
                : message.type === 'err'
                  ? 'bg-[var(--danger-bg)] border-[var(--danger-border)] text-[var(--danger-text)]'
                  : 'bg-[var(--bg-well)] border-[var(--border-hairline)] text-[var(--ink-secondary)]'
            }`}
          >
            <span className="inline-flex items-center gap-1.5">
              {message.type === 'ok' && <Check className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />}
              {message.text}
            </span>
          </div>
        )}

        <div className="flex flex-wrap items-center gap-3 pt-1">
          <button
            type="submit"
            disabled={saving}
            className="h-10 px-5 rounded-lg text-sm swiss-btn-primary inline-flex items-center gap-2 cursor-pointer"
          >
            {saving ? <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" /> : <Save className="w-4 h-4" aria-hidden="true" />}
            Save Broadcast Settings
          </button>
          <button
            type="button"
            onClick={handleTestSend}
            disabled={testing}
            className="h-10 px-4 rounded-lg text-sm swiss-btn-secondary inline-flex items-center gap-2 cursor-pointer"
          >
            {testing ? <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" /> : <Send className="w-4 h-4" aria-hidden="true" />}
            Send Test {settings.activePair}
          </button>
        </div>
      </div>

      <div className="studio-surface rounded-xl p-6 space-y-5">
        <div className="border-b border-[var(--border-hairline)] pb-4">
          <div className="flex items-center gap-2 text-xs text-[var(--ink-muted)] mb-1">
            <Users className="w-3.5 h-3.5" aria-hidden="true" />
            <span>Signal Members</span>
            <span aria-hidden="true">·</span>
            <span>AI check: {envStatus.geminiConfigured ? 'On (Gemini)' : 'Off - add GEMINI_API_KEY'}</span>
          </div>
          <h2 className="font-display text-lg font-semibold text-[var(--ink-primary)]">Direct WhatsApp Members</h2>
          <p className="text-sm text-[var(--ink-secondary)] mt-1 max-w-2xl">
            "Every minute" members get one message each minute with a signal (direction, entry and exit price and time) for all 8
            pairs, strong or not. "Strong + digest" members get strong signals instantly and the best {settings.memberBatchSize} every{' '}
            {settings.memberBatchMinutes} minutes.
          </p>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
          <div className="space-y-1.5">
            <label htmlFor="sig-strong" className="block text-xs font-medium text-[var(--ink-secondary)]">
              Strong signal at or above (%)
            </label>
            <input
              id="sig-strong"
              type="number"
              min={60}
              max={95}
              value={Math.round(settings.strongThreshold * 100)}
              onChange={(e) =>
                setSettings((prev) => ({
                  ...prev,
                  strongThreshold: Math.min(0.95, Math.max(0.6, (Number(e.target.value) || 70) / 100)),
                }))
              }
              className="w-full h-10 px-3 rounded-lg text-sm font-mono tabular-nums swiss-input"
            />
          </div>
          <div className="space-y-1.5">
            <label htmlFor="sig-batch-min" className="block text-xs font-medium text-[var(--ink-secondary)]">
              Digest every (minutes)
            </label>
            <input
              id="sig-batch-min"
              type="number"
              min={1}
              max={60}
              value={settings.memberBatchMinutes}
              onChange={(e) =>
                setSettings((prev) => ({ ...prev, memberBatchMinutes: Math.min(60, Math.max(1, Number(e.target.value) || 5)) }))
              }
              className="w-full h-10 px-3 rounded-lg text-sm font-mono tabular-nums swiss-input"
            />
          </div>
          <div className="space-y-1.5">
            <label htmlFor="sig-batch-size" className="block text-xs font-medium text-[var(--ink-secondary)]">
              Signals per digest
            </label>
            <input
              id="sig-batch-size"
              type="number"
              min={1}
              max={5}
              value={settings.memberBatchSize}
              onChange={(e) =>
                setSettings((prev) => ({ ...prev, memberBatchSize: Math.min(5, Math.max(1, Number(e.target.value) || 2)) }))
              }
              className="w-full h-10 px-3 rounded-lg text-sm font-mono tabular-nums swiss-input"
            />
          </div>
        </div>

        <div className="space-y-2">
          {settings.members.length === 0 && (
            <p className="text-xs text-[var(--ink-muted)]">No members yet. Add a WhatsApp number below.</p>
          )}
          {settings.members.map((m, i) => {
            const d = delivery[m.number];
            return (
              <div
                key={m.number}
                className="flex flex-wrap items-center gap-2.5 rounded-lg bg-[var(--bg-well)] border border-[var(--border-hairline)] px-3 py-2.5"
              >
                <input
                  type="checkbox"
                  checked={m.enabled}
                  onChange={(e) => updateMember(i, { enabled: e.target.checked })}
                  aria-label={`Enable +${m.number}`}
                  className="h-4 w-4 accent-[var(--accent-primary)]"
                />
                <div className="min-w-[10rem] flex-1">
                  <div className="text-sm font-mono tabular-nums text-[var(--ink-primary)]">+{m.number}</div>
                  <input
                    type="text"
                    value={m.name}
                    maxLength={40}
                    placeholder="Name (optional)"
                    onChange={(e) => updateMember(i, { name: e.target.value })}
                    className="mt-1 w-full h-8 px-2 rounded-md text-xs swiss-input"
                  />
                </div>
                <select
                  value={m.mode}
                  onChange={(e) => updateMember(i, { mode: e.target.value as SignalMember['mode'] })}
                  aria-label={`Delivery mode for +${m.number}`}
                  className="h-9 px-2.5 rounded-lg text-xs swiss-input"
                >
                  <option value="all">Every minute (8 signals)</option>
                  <option value="both">Strong + digest</option>
                  <option value="strong">Strong only</option>
                  <option value="batch">Digest only</option>
                </select>
                <span className="text-xs text-[var(--ink-muted)] min-w-[7rem]">
                  {d ? `${d.ok ? 'Delivered' : 'Failed'}: ${new Date(d.at).toLocaleTimeString()}${d.ok ? '' : ` (${d.detail})`}` : 'No sends yet'}
                </span>
                <button
                  type="button"
                  onClick={() => handleTestMember(m.number)}
                  disabled={testingNumber === m.number}
                  className="h-9 px-3 rounded-lg text-xs swiss-btn-secondary inline-flex items-center gap-1.5 cursor-pointer"
                >
                  {testingNumber === m.number ? <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" /> : <Send className="w-3.5 h-3.5" aria-hidden="true" />}
                  Test
                </button>
                <button
                  type="button"
                  onClick={() => setSettings((prev) => ({ ...prev, members: prev.members.filter((_, idx) => idx !== i) }))}
                  aria-label={`Remove +${m.number}`}
                  className="h-9 w-9 rounded-lg swiss-btn-secondary inline-flex items-center justify-center cursor-pointer"
                >
                  <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                </button>
              </div>
            );
          })}
        </div>

        <div className="flex flex-col sm:flex-row gap-2.5">
          <input
            type="tel"
            value={newNumber}
            onChange={(e) => setNewNumber(e.target.value)}
            placeholder="923479634416 (country code, no +)"
            aria-label="New member phone number"
            className="flex-1 h-10 px-3.5 rounded-lg text-sm font-mono swiss-input"
          />
          <input
            type="text"
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            placeholder="Name (optional)"
            aria-label="New member name"
            className="sm:w-48 h-10 px-3.5 rounded-lg text-sm swiss-input"
          />
          <button
            type="button"
            onClick={addMember}
            className="h-10 px-4 rounded-lg text-sm swiss-btn-secondary inline-flex items-center justify-center gap-2 cursor-pointer"
          >
            <Plus className="w-4 h-4" aria-hidden="true" />
            Add Member
          </button>
        </div>
      </div>
    </form>
  );
}
