import { FormEvent, useCallback, useEffect, useMemo, useState } from 'react';
import { AnimatePresence, motion, MotionConfig } from 'motion/react';
import {
  ArrowRight,
  ArrowUpRight,
  Check,
  Copy,
  KeyRound,
  Loader2,
  LogOut,
  Menu,
  Moon,
  Play,
  RefreshCw,
  Search,
  Settings,
  ShieldCheck,
  Smartphone,
  Sun,
  X,
} from 'lucide-react';
import SettingsPage from './SettingsPage';
import SignalsPage from './SignalsPage';

type ThemeMode = 'light' | 'dark';
type CommandCategory = 'all' | 'albums' | 'sim' | 'calls' | 'owner' | 'signals';

interface PairResponse {
  success?: boolean;
  alreadyConnected?: boolean;
  code?: string;
  rawCode?: string;
  cleanNumber?: string;
  sessionId?: string | null;
  message?: string;
  error?: string;
}

interface LogoutSessionResponse {
  success?: boolean;
  cleanNumber?: string;
  message?: string;
  error?: string;
}

interface HealthResponse {
  status?: string;
  uptimeFormatted?: string;
  uptimeSeconds?: number;
  memoryRssMb?: number;
  heapUsedMb?: number;
  activeSessionsCount?: number;
  persistenceMode?: string;
  volumeWritable?: boolean;
  supabaseConfigured?: boolean;
}

interface CommandEntry {
  cmd: string;
  category: Exclude<CommandCategory, 'all'>;
  categoryLabel: string;
  access: string;
  description: string;
  example: string;
}

const COMMANDS: CommandEntry[] = [
  {
    cmd: '.yts <query>',
    category: 'albums',
    categoryLabel: 'Albums & Media',
    access: 'Public',
    description: 'Fetches up to 8 YouTube results as a swipeable Meta-style album with Audio MP3 and Video MP4 buttons on every card.',
    example: '.yts Pasoori Ali Sethi',
  },
  {
    cmd: '.xnxx <query>',
    category: 'albums',
    categoryLabel: 'Albums & Media',
    access: 'Public',
    description: 'Sends up to 8 swipeable search album cards with thumbnails, fallback cover art, and Audio MP3 or Video MP4 buttons.',
    example: '.xnxx search keyword',
  },
  {
    cmd: '.menu',
    category: 'albums',
    categoryLabel: 'Albums & Media',
    access: 'Public',
    description: 'Opens the animated typewriter menu with Style 5 swipeable carousels and Style 6 interactive sheets.',
    example: '.menu',
  },
  {
    cmd: '.sim <number>',
    category: 'sim',
    categoryLabel: 'SIM & Lookup',
    access: 'Public',
    description: 'Normalizes +92/92/0092 to local 03XXXXXXXXX, queries ft-simdb, strips promo links, attaches WhatsApp DP or menu cover, and adds a Copy button.',
    example: '.sim +923006918478',
  },
  {
    cmd: '<phone number>',
    category: 'sim',
    categoryLabel: 'SIM & Lookup',
    access: 'Public',
    description: 'Sending any Pakistani number directly in chat triggers the swipeable SIM album attributed to Zaid LTD.',
    example: '+923006918478',
  },
  {
    cmd: '.vcall <number>',
    category: 'calls',
    categoryLabel: 'Calls & VoIP',
    access: 'Owner',
    description: 'Starts a custom video call using your selected clip or portrait with video built-in voice or saved audio toggle.',
    example: '.vcall +923299931199',
  },
  {
    cmd: '.acall <number>',
    category: 'calls',
    categoryLabel: 'Calls & VoIP',
    access: 'Owner',
    description: 'Starts a custom audio call and records only the other person directly into your linked number DM.',
    example: '.acall +923299931199',
  },
  {
    cmd: '.endcall',
    category: 'calls',
    categoryLabel: 'Calls & VoIP',
    access: 'Owner',
    description: 'Ends the active call cleanly and sends the peer-only MP4 or MP3 recording straight to your personal DM.',
    example: '.endcall',
  },
  {
    cmd: '.ov <number> <text>',
    category: 'owner',
    categoryLabel: 'Owner & Sudo',
    access: 'Owner / Sudo',
    description: 'Sends text in View Once format, or reply to any image, video, or audio to deliver that media as View Once.',
    example: '.ov +923299931199 Hello',
  },
  {
    cmd: '.fwd <number>',
    category: 'owner',
    categoryLabel: 'Owner & Sudo',
    access: 'Owner / Sudo',
    description: 'Forwards any replied message with zero forwarded tag. Audio and voice messages convert to live recorded PTT voice notes.',
    example: '.fwd +923299931199',
  },
  {
    cmd: '.trace <number>',
    category: 'owner',
    categoryLabel: 'Owner & Sudo',
    access: 'Owner / Sudo',
    description: 'Tracks online/offline presence in real time and sends alerts like "Online at 05:37 am" to owner DM.',
    example: '.trace +923299931199',
  },
  {
    cmd: '.trace stop <number|all>',
    category: 'owner',
    categoryLabel: 'Owner & Sudo',
    access: 'Owner / Sudo',
    description: 'Stops active presence tracking for a single target or clears all watched numbers for the session.',
    example: '.trace stop all',
  },
  {
    cmd: '.sig',
    category: 'signals',
    categoryLabel: 'Signals & AI',
    access: 'Public',
    description: 'Opens interactive OTC Forex pair selector buttons for the hybrid Twelve Data + Yahoo Finance prediction engine.',
    example: '.sig',
  },
  {
    cmd: '.sig top',
    category: 'signals',
    categoryLabel: 'Signals & AI',
    access: 'Public',
    description: 'Scans the 8-pair Major Forex watchlist and returns only the top high-confidence CALL/PUT setups meeting threshold.',
    example: '.sig top',
  },
  {
    cmd: '.sig <pair>',
    category: 'signals',
    categoryLabel: 'Signals & AI',
    access: 'Public',
    description: 'Returns a compact UP/DOWN signal with Entry and Exit price + timestamps for the chosen Forex pair.',
    example: '.sig GBP/USD',
  },
  {
    cmd: '.sigset <option>',
    category: 'signals',
    categoryLabel: 'Signals & AI',
    access: 'Owner / Sudo',
    description: 'Changes the auto-broadcast pair, interval, confidence threshold, cooldown, caption, target channel, or on/off toggle.',
    example: '.sigset pair EUR/USD',
  },
];

const FILTER_TABS: { id: CommandCategory; label: string }[] = [
  { id: 'all', label: 'All Commands' },
  { id: 'albums', label: 'Albums & Media' },
  { id: 'sim', label: 'SIM & Lookup' },
  { id: 'calls', label: 'Calls & VoIP' },
  { id: 'owner', label: 'Owner & Sudo' },
  { id: 'signals', label: 'Signals & AI' },
];

const SPECS = [
  { value: '158+', label: 'Registered Plugins', detail: 'Auto-loaded command modules' },
  { value: '6', label: 'Interactive Styles', detail: 'Carousels, tables, code sheets' },
  { value: '24/7', label: 'Socket Watchdog', detail: 'Deduplicated reconnect & RAM sweep' },
  { value: '0 MB', label: 'Call Disk Retention', detail: 'Peer recordings sent to Self-DM' },
];

const TYPEWRITER_STAGES = [
  'Connecting to session storage...',
  'Fetching thumbnails and WhatsApp profile...',
  'Composing swipeable album cards...',
];

const SAMPLE_ALBUM_CARDS = [
  { title: 'Result 01 · Official Video', meta: '03:48 · HD Stream', actionA: 'Audio MP3', actionB: 'Video MP4' },
  { title: 'Result 02 · Live Acoustic', meta: '04:12 · Studio Cut', actionA: 'Audio MP3', actionB: 'Video MP4' },
  { title: 'Result 03 · Remix Edit', meta: '02:56 · Stereo Mix', actionA: 'Audio MP3', actionB: 'Video MP4' },
];

const STABILITY_ITEMS = [
  {
    num: '01',
    title: 'Bounded LRU Caches',
    desc: 'Message stores, vault deduplication sets, contacts, chat history, and presence trackers stay strictly capped in RAM.',
  },
  {
    num: '02',
    title: 'Disk-Backed Uploads',
    desc: 'Custom call videos and audio stream to temporary disk files and delete immediately when each request completes.',
  },
  {
    num: '03',
    title: 'Single-Flight Reconnects',
    desc: 'Overlapping reconnect timers are cancelled automatically, and native call managers tear down cleanly before socket replacement.',
  },
  {
    num: '04',
    title: 'Periodic Hygiene Sweep',
    desc: 'Every 15 minutes the runtime prunes stale caches, clears old scratch files, and logs memory pressure before OOM occurs.',
  },
];

function normalizePkPreview(raw: string): string {
  const digits = raw.replace(/\D/g, '');
  if (!digits) return '';
  if (digits.startsWith('00')) return digits.slice(2);
  if (digits.startsWith('0') && digits.length === 11) return `92${digits.slice(1)}`;
  return digits;
}

async function readJsonSafe<T>(res: Response): Promise<T> {
  const raw = await res.text();
  if (!raw.trim()) return {} as T;
  try {
    return JSON.parse(raw) as T;
  } catch {
    throw new Error(`Unexpected response from server (HTTP ${res.status}).`);
  }
}

function StudioImageFrame() {
  const [imgFailed, setImgFailed] = useState(false);

  return (
    <div className="relative overflow-hidden rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-well)] aspect-[16/9]">
      {!imgFailed ? (
        <>
          <img
            src="/assets/aistudio/IMG-20261218-WA6141_c821f3b7.jpg"
            alt="ZAID MD automation studio cover"
            referrerPolicy="no-referrer"
            onError={() => setImgFailed(true)}
            className="h-full w-full object-cover object-center"
          />
          <div className="absolute inset-0 bg-gradient-to-t from-black/70 via-black/15 to-transparent" />
          <div className="absolute bottom-3 left-4 right-4 flex items-center justify-between text-xs text-white/95">
            <span className="font-medium">ZAID MD Studio Identity</span>
            <span className="font-mono text-white/80">Zaid LTD.</span>
          </div>
        </>
      ) : (
        <div className="h-full w-full flex flex-col items-center justify-center p-6 text-center bg-gradient-to-br from-[var(--bg-well)] to-[var(--bg-surface)]">
          <p className="font-display text-lg font-semibold text-[var(--ink-primary)]">ZAID MD</p>
          <p className="text-xs text-[var(--ink-secondary)] mt-1">WhatsApp Multi-Device Automation · Zaid LTD.</p>
        </div>
      )}
    </div>
  );
}

function AlbumPreviewWidget() {
  const [stage, setStage] = useState(3);
  const [activeCard, setActiveCard] = useState(0);
  const [runKey, setRunKey] = useState(0);

  const replay = useCallback(() => {
    setStage(0);
    setRunKey((k) => k + 1);
  }, []);

  useEffect(() => {
    if (stage >= 3) return;
    const delay = stage === 0 ? 460 : stage === 1 ? 500 : 520;
    const id = window.setTimeout(() => setStage((s) => Math.min(3, s + 1)), delay);
    return () => window.clearTimeout(id);
  }, [stage, runKey]);

  const card = SAMPLE_ALBUM_CARDS[activeCard];

  return (
    <div className="swiss-surface rounded-xl p-5 sm:p-6 flex flex-col justify-between h-full gap-5">
      <div className="flex items-center justify-between gap-4 border-b border-[var(--border-hairline)] pb-4">
        <div>
          <h3 className="font-display text-sm font-semibold text-[var(--ink-primary)]">
            Interactive Album Preview
          </h3>
          <p className="text-xs text-[var(--ink-secondary)] mt-0.5">
            Progressive typewriter edit unfolding into swipeable cards.
          </p>
        </div>
        <button
          type="button"
          onClick={replay}
          className="swiss-btn-secondary h-8 px-3 rounded-md text-xs inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
        >
          <Play className="w-3 h-3 text-[var(--accent-primary)]" aria-hidden="true" />
          <span>Replay</span>
        </button>
      </div>

      <div className="swiss-well rounded-lg p-4 sm:p-5 min-h-[210px] flex flex-col justify-center">
        <AnimatePresence mode="wait">
          {stage < 3 ? (
            <motion.div
              key={`stage-${runKey}-${stage}`}
              initial={{ opacity: 0, y: 6 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -4 }}
              transition={{ duration: 0.16, ease: [0.16, 1, 0.3, 1] }}
              className="space-y-2.5"
            >
              <p className="text-[11px] font-mono text-[var(--accent-text)]">
                Step {stage + 1} of 3 · Editing message
              </p>
              <p className="text-sm font-mono text-[var(--ink-primary)]">
                {TYPEWRITER_STAGES[stage]}
              </p>
              <div className="h-1 w-full rounded-full bg-[var(--border-hairline)] overflow-hidden">
                <motion.div
                  className="h-full bg-[var(--accent-primary)]"
                  initial={{ width: `${stage * 33}%` }}
                  animate={{ width: `${(stage + 1) * 33}%` }}
                  transition={{ duration: 0.32 }}
                />
              </div>
            </motion.div>
          ) : (
            <motion.div
              key={`ready-${runKey}`}
              initial={{ opacity: 0, y: 8 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.18, ease: [0.16, 1, 0.3, 1] }}
              className="space-y-4"
            >
              <div className="flex items-center justify-between text-xs text-[var(--ink-secondary)]">
                <span className="font-mono">Card {activeCard + 1} of {SAMPLE_ALBUM_CARDS.length}</span>
                <div className="flex items-center gap-1">
                  {SAMPLE_ALBUM_CARDS.map((_, idx) => (
                    <button
                      key={idx}
                      type="button"
                      onClick={() => setActiveCard(idx)}
                      className={`h-7 px-2 rounded text-[11px] font-mono transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                        activeCard === idx
                          ? 'bg-[var(--accent-primary)] text-white font-semibold'
                          : 'bg-[var(--bg-surface)] text-[var(--ink-secondary)] border border-[var(--border-hairline)] hover:border-[var(--border-strong)]'
                      }`}
                    >
                      0{idx + 1}
                    </button>
                  ))}
                </div>
              </div>

              <div className="rounded-md border border-[var(--border-hairline)] bg-[var(--bg-surface)] p-4 space-y-3">
                <div>
                  <p className="font-display text-sm font-semibold text-[var(--ink-primary)]">{card.title}</p>
                  <p className="text-xs font-mono text-[var(--ink-secondary)] mt-0.5">
                    {card.meta} · Powered By Zaid LTD.
                  </p>
                </div>
                <div className="grid grid-cols-2 gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() => setActiveCard((i) => (i + 1) % SAMPLE_ALBUM_CARDS.length)}
                    className="h-9 px-3 rounded-md text-xs font-medium bg-[var(--bg-well)] hover:bg-[var(--bg-well-hover)] text-[var(--ink-primary)] border border-[var(--border-hairline)] transition-colors whitespace-nowrap cursor-pointer"
                  >
                    {card.actionA}
                  </button>
                  <button
                    type="button"
                    onClick={() => setActiveCard((i) => (i + 1) % SAMPLE_ALBUM_CARDS.length)}
                    className="h-9 px-3 rounded-md text-xs font-semibold bg-[var(--accent-soft)] text-[var(--accent-text)] border border-[var(--accent-primary)]/25 transition-colors whitespace-nowrap cursor-pointer"
                  >
                    {card.actionB}
                  </button>
                </div>
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    </div>
  );
}

export function App() {
  const [theme, setTheme] = useState<ThemeMode>(() => {
    if (typeof window === 'undefined') return 'light';
    try {
      return localStorage.getItem('zaid-theme') === 'dark' ? 'dark' : 'light';
    } catch {
      return 'light';
    }
  });

  const [currentPath, setCurrentPath] = useState<string>(() => {
    if (typeof window === 'undefined') return '/';
    if (window.location.pathname.startsWith('/settings')) return '/settings';
    if (window.location.pathname.startsWith('/signals')) return '/signals';
    return '/';
  });
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  // Pairing state
  const [phoneNumber, setPhoneNumber] = useState('');
  const [loading, setLoading] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [statusNote, setStatusNote] = useState<string | null>(null);
  const [pairingCode, setPairingCode] = useState<string | null>(null);
  const [rawCode, setRawCode] = useState<string | null>(null);
  const [linkedNumber, setLinkedNumber] = useState<string | null>(null);
  const [connected, setConnected] = useState(false);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [copiedCode, setCopiedCode] = useState(false);
  const [copiedSession, setCopiedSession] = useState(false);

  // Settings Studio auth pass-through state
  const [settingsToken, setSettingsToken] = useState<string | null>(null);
  const [settingsNumber, setSettingsNumber] = useState<string | null>(null);

  // Command reference state
  const [commandFilter, setCommandFilter] = useState<CommandCategory>('all');
  const [commandQuery, setCommandQuery] = useState('');
  const [copiedCmd, setCopiedCmd] = useState<string | null>(null);

  // Live health telemetry
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [healthLoading, setHealthLoading] = useState(false);
  const [healthError, setHealthError] = useState<string | null>(null);

  const isSettings = currentPath === '/settings';
  const isSignals = currentPath === '/signals';

  useEffect(() => {
    const root = document.documentElement;
    if (theme === 'dark') {
      root.classList.add('dark');
    } else {
      root.classList.remove('dark');
    }
    try {
      localStorage.setItem('zaid-theme', theme);
    } catch {
      // Ignore storage errors in restricted browsers
    }
  }, [theme]);

  useEffect(() => {
    const onPopState = () => {
      const p = window.location.pathname;
      if (p.startsWith('/settings')) setCurrentPath('/settings');
      else if (p.startsWith('/signals')) setCurrentPath('/signals');
      else setCurrentPath('/');
      setMobileMenuOpen(false);
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  const navigate = useCallback((nextPath: string, hash?: string) => {
    if (typeof window !== 'undefined') {
      const url = hash ? `${nextPath}${hash}` : nextPath;
      if (window.location.pathname !== nextPath || window.location.hash !== (hash || '')) {
        window.history.pushState({}, '', url);
      }
      setCurrentPath(nextPath);
      setMobileMenuOpen(false);
      if (hash) {
        window.setTimeout(() => {
          document.querySelector(hash)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }, 50);
      } else {
        window.scrollTo({ top: 0, behavior: 'smooth' });
      }
    }
  }, []);

  const fetchHealth = useCallback(async () => {
    setHealthLoading(true);
    setHealthError(null);
    try {
      const res = await fetch('/api/health');
      if (!res.ok) throw new Error(`Health check returned HTTP ${res.status}`);
      const data = await readJsonSafe<HealthResponse>(res);
      setHealth(data);
    } catch (err) {
      setHealthError(err instanceof Error ? err.message : 'Unable to reach server health endpoint.');
    } finally {
      setHealthLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchHealth();
  }, [fetchHealth]);

  // Poll pairing status after code generation
  useEffect(() => {
    if (!linkedNumber || connected || !pairingCode) return;
    let active = true;
    const poll = async () => {
      try {
        const res = await fetch(`/api/pair/status?phoneNumber=${encodeURIComponent(linkedNumber)}`);
        if (!res.ok) return;
        const data = await readJsonSafe<PairResponse>(res);
        if (!active) return;
        if (data.alreadyConnected || (data as { connected?: boolean }).connected) {
          setConnected(true);
          setSessionId(data.sessionId || null);
          setStatusNote(`WhatsApp +${linkedNumber} connected successfully.`);
        }
      } catch {
        // Silent retry during polling window
      }
    };
    const timer = window.setInterval(poll, 3000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [linkedNumber, connected, pairingCode]);

  const previewNormalized = normalizePkPreview(phoneNumber);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setStatusNote(null);

    const normalized = normalizePkPreview(phoneNumber);
    if (!normalized || normalized.length < 7) {
      setError('Enter a valid WhatsApp number (e.g. 03299931199 or +923299931199).');
      return;
    }

    setLoading(true);
    setPairingCode(null);
    setRawCode(null);
    setConnected(false);
    setSessionId(null);

    try {
      const res = await fetch('/api/pair', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phoneNumber: normalized }),
      });

      const data = await readJsonSafe<PairResponse>(res);
      if (!res.ok || data.error) {
        throw new Error(data.error || 'Could not generate pairing code.');
      }

      const targetClean = data.cleanNumber || normalized;
      setLinkedNumber(targetClean);

      if (data.alreadyConnected) {
        setConnected(true);
        setSessionId(data.sessionId || null);
        setStatusNote(data.message || `WhatsApp +${targetClean} is already linked.`);
      } else {
        setPairingCode(data.code || 'ZA1D-K1NG');
        setRawCode(data.rawCode || (data.code || 'ZA1DK1NG').replace(/[^A-Z0-9]/gi, ''));
        setStatusNote('Enter this code on WhatsApp within 3 minutes.');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to request pairing code.');
    } finally {
      setLoading(false);
    }
  }

  async function handleLogoutAndWipe(targetOverride?: string) {
    const candidate = (targetOverride || linkedNumber || phoneNumber).trim();
    const digits = normalizePkPreview(candidate);
    if (!digits || digits.length < 7) {
      setError('Enter the WhatsApp number you want to log out and wipe before relinking.');
      return;
    }

    setError(null);
    setLoggingOut(true);

    try {
      const res = await fetch('/api/session/logout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phoneNumber: digits }),
      });

      const data = await readJsonSafe<LogoutSessionResponse>(res);
      if (!res.ok || data.error) {
        throw new Error(data.error || 'Failed to log out and wipe session.');
      }

      const cleanTarget = data.cleanNumber || digits;
      setPairingCode(null);
      setRawCode(null);
      setLinkedNumber(null);
      setConnected(false);
      setSessionId(null);
      if (!phoneNumber.trim()) {
        setPhoneNumber(`+${cleanTarget}`);
      }
      setStatusNote(
        data.message || `Logged out and wiped session for +${cleanTarget}. Ready to link again.`
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to log out and wipe session.');
    } finally {
      setLoggingOut(false);
    }
  }

  async function copyText(value: string, kind: 'code' | 'session' | 'cmd') {
    try {
      await navigator.clipboard.writeText(value);
      if (kind === 'code') {
        setCopiedCode(true);
        window.setTimeout(() => setCopiedCode(false), 1800);
      } else if (kind === 'session') {
        setCopiedSession(true);
        window.setTimeout(() => setCopiedSession(false), 1800);
      } else {
        setCopiedCmd(value);
        window.setTimeout(() => setCopiedCmd(null), 1600);
      }
    } catch {
      // Clipboard blocked in restricted iframe
    }
  }

  const filteredCommands = useMemo(() => {
    const q = commandQuery.trim().toLowerCase();
    return COMMANDS.filter((item) => {
      if (commandFilter !== 'all' && item.category !== commandFilter) return false;
      if (!q) return true;
      return (
        item.cmd.toLowerCase().includes(q) ||
        item.description.toLowerCase().includes(q) ||
        item.categoryLabel.toLowerCase().includes(q) ||
        item.access.toLowerCase().includes(q)
      );
    });
  }, [commandFilter, commandQuery]);

  const toggleTheme = () => setTheme((prev) => (prev === 'light' ? 'dark' : 'light'));

  return (
    <MotionConfig reducedMotion="user">
      <div className="min-h-screen flex flex-col swiss-canvas">
        {/* Strict 3-Zone Editorial Swiss Header */}
        <header className="sticky top-0 z-40 swiss-header">
          <div className="max-w-[1280px] mx-auto px-4 sm:px-6 lg:px-8 h-16 flex items-center justify-between gap-8">
            {/* Zone 1: Single-line wordmark only */}
            <a
              href="/"
              onClick={(e) => {
                e.preventDefault();
                navigate('/');
              }}
              className="font-display text-base sm:text-lg font-bold tracking-tight text-[var(--ink-primary)] whitespace-nowrap shrink-0"
            >
              ZAID MD
            </a>

            {/* Zone 2: 4 concise single-line links */}
            <nav className="hidden md:flex items-center gap-7 text-sm font-medium text-[var(--ink-secondary)]">
              <a
                href="#pair"
                onClick={(e) => {
                  e.preventDefault();
                  navigate('/', '#pair');
                }}
                className="hover:text-[var(--ink-primary)] transition-colors whitespace-nowrap shrink-0"
              >
                Pair
              </a>
              <a
                href="#capabilities"
                onClick={(e) => {
                  e.preventDefault();
                  navigate('/', '#capabilities');
                }}
                className="hover:text-[var(--ink-primary)] transition-colors whitespace-nowrap shrink-0"
              >
                Capabilities
              </a>
              <a
                href="#commands"
                onClick={(e) => {
                  e.preventDefault();
                  navigate('/', '#commands');
                }}
                className="hover:text-[var(--ink-primary)] transition-colors whitespace-nowrap shrink-0"
              >
                Commands
              </a>
              <a
                href="#status"
                onClick={(e) => {
                  e.preventDefault();
                  navigate('/', '#status');
                }}
                className="hover:text-[var(--ink-primary)] transition-colors whitespace-nowrap shrink-0"
              >
                Status
              </a>
              <a
                href="/signals"
                onClick={(e) => {
                  e.preventDefault();
                  navigate('/signals');
                }}
                className={`hover:text-[var(--ink-primary)] transition-colors whitespace-nowrap shrink-0 ${
                  isSignals ? 'text-[var(--ink-primary)] font-semibold' : ''
                }`}
              >
                Signals
              </a>
            </nav>

            {/* Zone 3: Theme toggle + single primary action */}
            <div className="flex items-center gap-2.5 shrink-0">
              <button
                type="button"
                onClick={toggleTheme}
                aria-label={theme === 'light' ? 'Switch to dark mode' : 'Switch to light mode'}
                className="h-9 w-9 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-surface)] hover:bg-[var(--bg-well)] text-[var(--ink-primary)] inline-flex items-center justify-center transition-colors cursor-pointer shrink-0"
              >
                {theme === 'light' ? (
                  <Moon className="w-4 h-4" aria-hidden="true" />
                ) : (
                  <Sun className="w-4 h-4" aria-hidden="true" />
                )}
              </button>

              <button
                type="button"
                onClick={() => navigate(isSettings || isSignals ? '/' : '/settings')}
                className="swiss-btn-primary h-9 px-4 rounded-md text-xs sm:text-sm inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
              >
                {isSettings || isSignals ? (
                  <span>Back to Home</span>
                ) : (
                  <>
                    <Settings className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>Open Settings</span>
                  </>
                )}
              </button>

              <button
                type="button"
                onClick={() => setMobileMenuOpen((v) => !v)}
                aria-label="Toggle navigation menu"
                className="md:hidden h-9 w-9 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-surface)] text-[var(--ink-primary)] inline-flex items-center justify-center cursor-pointer shrink-0"
              >
                {mobileMenuOpen ? <X className="w-4 h-4" /> : <Menu className="w-4 h-4" />}
              </button>
            </div>
          </div>

          <AnimatePresence>
            {mobileMenuOpen && (
              <motion.div
                initial={{ opacity: 0, y: -6 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -6 }}
                transition={{ duration: 0.14 }}
                className="md:hidden border-t border-[var(--border-hairline)] bg-[var(--bg-surface)] px-4 py-3 flex items-center justify-between gap-4 overflow-x-auto"
              >
                {['pair', 'capabilities', 'commands', 'status'].map((section) => (
                  <a
                    key={section}
                    href={`#${section}`}
                    onClick={(e) => {
                      e.preventDefault();
                      navigate('/', `#${section}`);
                    }}
                    className="text-sm font-medium text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] capitalize whitespace-nowrap shrink-0 py-1"
                  >
                    {section}
                  </a>
                ))}
                <a
                  href="/signals"
                  onClick={(e) => {
                    e.preventDefault();
                    navigate('/signals');
                  }}
                  className={`text-sm font-medium hover:text-[var(--ink-primary)] whitespace-nowrap shrink-0 py-1 ${
                    isSignals ? 'text-[var(--ink-primary)] font-semibold' : 'text-[var(--ink-secondary)]'
                  }`}
                >
                  Signals
                </a>
              </motion.div>
            )}
          </AnimatePresence>
        </header>

        <main className="flex-1 w-full">
          {isSettings ? (
            <div className="max-w-[1280px] mx-auto px-4 sm:px-6 lg:px-8 py-8">
              <SettingsPage
                token={settingsToken}
                cleanNumber={settingsNumber}
                onAuthenticated={(tok, num) => {
                  setSettingsToken(tok);
                  setSettingsNumber(num);
                }}
                onLogout={() => {
                  setSettingsToken(null);
                  setSettingsNumber(null);
                }}
                onSessionWiped={() => {
                  setPairingCode(null);
                  setRawCode(null);
                  setLinkedNumber(null);
                  setConnected(false);
                  setSessionId(null);
                }}
              />
            </div>
          ) : isSignals ? (
            <div className="max-w-[1280px] mx-auto px-4 sm:px-6 lg:px-8 py-8">
              <SignalsPage />
            </div>
          ) : (
            <>
              {/* Split Hero: Editorial Intro + Live Pairing Console */}
              <section id="pair" className="border-b border-[var(--border-hairline)]">
                <div className="max-w-[1280px] mx-auto px-4 sm:px-6 lg:px-8 py-12 sm:py-16 lg:py-20">
                  <div className="grid grid-cols-1 lg:grid-cols-12 gap-10 lg:gap-12 items-stretch">
                    {/* Left Column: Swiss Editorial Proposition */}
                    <div className="lg:col-span-7 flex flex-col justify-between gap-8">
                      <div className="space-y-5">
                        <p className="text-xs font-medium text-[var(--ink-secondary)] tracking-wide">
                          Zaid LTD. · WhatsApp Multi-Device · Railway Hardened
                        </p>
                        <h1 className="font-display font-bold text-[var(--ink-primary)] tracking-[-0.03em] leading-[1.06] text-balance" style={{ fontSize: 'clamp(2.25rem, 4.4vw, 3.85rem)' }}>
                          Automate WhatsApp with quiet precision.
                        </h1>
                        <p className="text-base sm:text-lg text-[var(--ink-secondary)] leading-relaxed max-w-[58ch]">
                          Link your number in seconds to run swipeable album searches, local Pakistani SIM lookups, custom call media hot-swapping, peer-only recordings sent straight to your DM, and real-time presence alerts.
                        </p>

                        <div className="flex flex-wrap items-center gap-3 pt-2">
                          <button
                            type="button"
                            onClick={() => navigate('/settings')}
                            className="swiss-btn-primary h-11 px-6 rounded-md text-sm inline-flex items-center gap-2 whitespace-nowrap cursor-pointer"
                          >
                            <span>Open Settings Studio</span>
                            <ArrowRight className="w-4 h-4" aria-hidden="true" />
                          </button>
                          <a
                            href="#commands"
                            onClick={(e) => {
                              e.preventDefault();
                              navigate('/', '#commands');
                            }}
                            className="swiss-btn-secondary h-11 px-5 rounded-md text-sm inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
                          >
                            <span>Browse Commands</span>
                            <ArrowUpRight className="w-4 h-4" aria-hidden="true" />
                          </a>
                        </div>
                      </div>

                      <StudioImageFrame />
                    </div>

                    {/* Right Column: Working Live WhatsApp Pairing Console */}
                    <div className="lg:col-span-5 flex flex-col">
                      <div className="swiss-surface rounded-xl p-6 sm:p-8 flex flex-col justify-between gap-6 h-full">
                        <div className="space-y-2 border-b border-[var(--border-hairline)] pb-5">
                          <div className="flex items-center justify-between gap-3">
                            <h2 className="font-display text-xl font-semibold text-[var(--ink-primary)] tracking-tight">
                              Link WhatsApp Number
                            </h2>
                            <Smartphone className="w-5 h-5 text-[var(--accent-primary)] shrink-0" aria-hidden="true" />
                          </div>
                          <p className="text-sm text-[var(--ink-secondary)]">
                            Enter your phone number to generate an 8-character WhatsApp pairing code.
                          </p>
                        </div>

                        <form onSubmit={handleSubmit} className="space-y-4">
                          <div className="space-y-1.5">
                            <label htmlFor="pair-phone" className="block text-xs font-medium text-[var(--ink-primary)]">
                              Phone Number
                            </label>
                            <input
                              id="pair-phone"
                              type="tel"
                              value={phoneNumber}
                              onChange={(e) => setPhoneNumber(e.target.value)}
                              placeholder="03299931199 or +923299931199"
                              className="swiss-input w-full h-11 px-3.5 rounded-md text-sm font-mono tabular-nums"
                              autoComplete="tel"
                            />
                            {previewNormalized && (
                              <p className="text-xs font-mono text-[var(--ink-secondary)] tabular-nums">
                                Normalized target: +{previewNormalized}
                              </p>
                            )}
                          </div>

                          <button
                            type="submit"
                            disabled={loading}
                            className="swiss-btn-primary w-full h-11 px-5 rounded-md text-sm inline-flex items-center justify-center gap-2 cursor-pointer disabled:opacity-60"
                          >
                            {loading ? (
                              <>
                                <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                                <span>Generating code...</span>
                              </>
                            ) : (
                              <>
                                <KeyRound className="w-4 h-4" aria-hidden="true" />
                                <span>Generate Pairing Code</span>
                              </>
                            )}
                          </button>
                        </form>

                        {/* Dynamic status / pairing result area */}
                        <div className="flex-1 flex flex-col justify-end space-y-4">
                          {error && (
                            <div
                              role="alert"
                              className="rounded-md p-3.5 text-xs leading-relaxed border"
                              style={{
                                backgroundColor: 'var(--danger-bg)',
                                borderColor: 'var(--danger-border)',
                                color: 'var(--danger-text)',
                              }}
                            >
                              {error}
                            </div>
                          )}

                          {statusNote && !error && (
                            <div className="swiss-well rounded-md p-3.5 text-xs text-[var(--ink-secondary)]">
                              {statusNote}
                            </div>
                          )}

                          {pairingCode && !connected && (
                            <div className="swiss-well rounded-lg p-5 space-y-4">
                              <div className="flex items-center justify-between gap-3">
                                <span className="text-xs font-medium text-[var(--ink-secondary)]">
                                  Pairing code for +{linkedNumber}
                                </span>
                                <button
                                  type="button"
                                  onClick={() => copyText(rawCode || pairingCode, 'code')}
                                  className="swiss-btn-secondary h-8 px-2.5 rounded text-xs inline-flex items-center gap-1 cursor-pointer whitespace-nowrap"
                                >
                                  {copiedCode ? (
                                    <>
                                      <Check className="w-3.5 h-3.5 text-[var(--accent-primary)]" />
                                      <span>Copied</span>
                                    </>
                                  ) : (
                                    <>
                                      <Copy className="w-3.5 h-3.5" />
                                      <span>Copy</span>
                                    </>
                                  )}
                                </button>
                              </div>
                              <p className="font-mono text-3xl sm:text-4xl font-bold tracking-[0.14em] text-[var(--ink-primary)] text-center tabular-nums">
                                {pairingCode}
                              </p>
                              <p className="text-xs text-[var(--ink-secondary)] leading-relaxed">
                                Open WhatsApp → Linked Devices → Link a Device → Link with phone number instead.
                              </p>
                            </div>
                          )}

                          {connected && (
                            <div className="rounded-lg border border-[var(--accent-primary)]/35 bg-[var(--accent-soft)] p-5 space-y-3">
                              <div className="flex items-center justify-between gap-3">
                                <div className="flex items-center gap-2 text-sm font-semibold text-[var(--accent-text)]">
                                  <ShieldCheck className="w-4 h-4 shrink-0" aria-hidden="true" />
                                  <span>Connected · +{linkedNumber}</span>
                                </div>
                                <button
                                  type="button"
                                  onClick={() => navigate('/settings')}
                                  className="text-xs font-semibold text-[var(--accent-text)] underline underline-offset-2 whitespace-nowrap cursor-pointer"
                                >
                                  Configure
                                </button>
                              </div>
                              {sessionId && (
                                <button
                                  type="button"
                                  onClick={() => copyText(sessionId, 'session')}
                                  className="swiss-btn-secondary w-full h-9 px-3 rounded text-xs inline-flex items-center justify-between gap-2 cursor-pointer"
                                >
                                  <span className="font-mono truncate">{sessionId}</span>
                                  {copiedSession ? (
                                    <Check className="w-3.5 h-3.5 text-[var(--accent-primary)] shrink-0" />
                                  ) : (
                                    <Copy className="w-3.5 h-3.5 shrink-0" />
                                  )}
                                </button>
                              )}
                            </div>
                          )}

                          <div className="flex items-center justify-between gap-3 pt-2 border-t border-[var(--border-hairline)]">
                            <span className="text-xs text-[var(--ink-secondary)]">
                              Need to reset an old link?
                            </span>
                            <button
                              type="button"
                              disabled={loggingOut}
                              onClick={() => handleLogoutAndWipe()}
                              className="text-xs font-medium text-[var(--ink-primary)] hover:text-[var(--danger-text)] inline-flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-50 whitespace-nowrap"
                            >
                              {loggingOut ? (
                                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                              ) : (
                                <LogOut className="w-3.5 h-3.5" />
                              )}
                              <span>Logout &amp; Wipe</span>
                            </button>
                          </div>
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              </section>

              {/* Full-Width 4-Column Tabular Specs Strip */}
              <section className="border-b border-[var(--border-hairline)] bg-[var(--bg-surface)]">
                <div className="max-w-[1280px] mx-auto px-4 sm:px-6 lg:px-8">
                  <div className="grid grid-cols-2 lg:grid-cols-4 divide-y lg:divide-y-0 lg:divide-x divide-[var(--border-hairline)]">
                    {SPECS.map((spec) => (
                      <div key={spec.label} className="py-7 lg:py-8 pr-6 lg:px-8 first:lg:pl-0 last:lg:pr-0">
                        <p className="font-mono text-2xl sm:text-3xl font-bold text-[var(--ink-primary)] tabular-nums">
                          {spec.value}
                        </p>
                        <p className="text-sm font-semibold text-[var(--ink-primary)] mt-1">{spec.label}</p>
                        <p className="text-xs text-[var(--ink-secondary)] mt-0.5">{spec.detail}</p>
                      </div>
                    ))}
                  </div>
                </div>
              </section>

              {/* Asymmetric Capability Showcase */}
              <section id="capabilities" className="border-b border-[var(--border-hairline)]">
                <div className="max-w-[1280px] mx-auto px-4 sm:px-6 lg:px-8 py-16 sm:py-20 space-y-12">
                  <div className="flex flex-col md:flex-row md:items-end md:justify-between gap-4">
                    <div className="space-y-2 max-w-[60ch]">
                      <p className="text-xs font-medium text-[var(--accent-text)]">Core Capabilities</p>
                      <h2 className="font-display text-2xl sm:text-4xl font-bold text-[var(--ink-primary)] tracking-[-0.025em] text-balance">
                        Built for daily operations, media, and long-running uptime.
                      </h2>
                    </div>
                    <p className="text-sm text-[var(--ink-secondary)] max-w-[38ch]">
                      Every module runs cleanly on WhatsApp Multi-Device with zero cluttered telemetry on your chats.
                    </p>
                  </div>

                  <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-stretch">
                    {/* Large Marquee Card 01 */}
                    <div className="lg:col-span-7 swiss-surface rounded-xl p-6 sm:p-8 flex flex-col justify-between gap-6">
                      <div className="space-y-3">
                        <p className="font-mono text-xs text-[var(--ink-muted)]">01 · Custom Calls &amp; Media</p>
                        <h3 className="font-display text-xl sm:text-2xl font-semibold text-[var(--ink-primary)]">
                          Live Call Media Changer &amp; Peer-Only Recording
                        </h3>
                        <p className="text-sm sm:text-base text-[var(--ink-secondary)] leading-relaxed max-w-[58ch]">
                          Hot-swap Full HD portraits, looped videos, or custom audio mid-call. Video calls play the video file&apos;s built-in voice by default with a one-tap toggle to switch back to saved audio. Call recordings capture only the other person and deliver MP4 (or MP3 if their camera is off) directly to your linked DM.
                        </p>
                      </div>
                      <div className="flex flex-wrap items-center gap-x-5 gap-y-2 pt-4 border-t border-[var(--border-hairline)] text-xs font-mono text-[var(--ink-secondary)]">
                        <span>Built-in video voice default</span>
                        <span aria-hidden="true">·</span>
                        <span>MP3 fallback when camera off</span>
                        <span aria-hidden="true">·</span>
                        <span>Direct Self-DM delivery</span>
                      </div>
                    </div>

                    {/* Interactive Preview Widget */}
                    <div className="lg:col-span-5">
                      <AlbumPreviewWidget />
                    </div>

                    {/* Capability 02 */}
                    <div className="lg:col-span-4 swiss-surface rounded-xl p-6 space-y-3">
                      <p className="font-mono text-xs text-[var(--ink-muted)]">02 · Swipeable Albums</p>
                      <h3 className="font-display text-lg font-semibold text-[var(--ink-primary)]">
                        Meta-Style Search Carousels
                      </h3>
                      <p className="text-sm text-[var(--ink-secondary)] leading-relaxed">
                        Send <code className="font-mono text-xs text-[var(--ink-primary)]">.yts</code> or <code className="font-mono text-xs text-[var(--ink-primary)]">.xnxx</code> to browse up to 8 swipeable thumbnail cards, each with dedicated Audio MP3 and Video MP4 buttons.
                      </p>
                    </div>

                    {/* Capability 03 */}
                    <div className="lg:col-span-4 swiss-surface rounded-xl p-6 space-y-3">
                      <p className="font-mono text-xs text-[var(--ink-muted)]">03 · SIM Intelligence</p>
                      <h3 className="font-display text-lg font-semibold text-[var(--ink-primary)]">
                        Pakistani SIM Lookup Albums
                      </h3>
                      <p className="text-sm text-[var(--ink-secondary)] leading-relaxed">
                        Paste any Pakistani number to normalize it to local <code className="font-mono text-xs text-[var(--ink-primary)]">03XXXXXXXXX</code> format, fetch strictly from ft-simdb, strip promo links, show WhatsApp DP or cover art, and add a Copy button under every card.
                      </p>
                    </div>

                    {/* Capability 04 */}
                    <div className="lg:col-span-4 swiss-surface rounded-xl p-6 space-y-3">
                      <p className="font-mono text-xs text-[var(--ink-muted)]">04 · Owner &amp; Sudo Suite</p>
                      <h3 className="font-display text-lg font-semibold text-[var(--ink-primary)]">
                        View-Once, Clean Forward &amp; Trace
                      </h3>
                      <p className="text-sm text-[var(--ink-secondary)] leading-relaxed">
                        Protected commands for owners and sudo users: <code className="font-mono text-xs text-[var(--ink-primary)]">.ov</code> sends view-once text or media, <code className="font-mono text-xs text-[var(--ink-primary)]">.fwd</code> strips forwarded tags and converts audio to live PTT notes, and <code className="font-mono text-xs text-[var(--ink-primary)]">.trace</code> sends real-time online/offline DM logs.
                      </p>
                    </div>
                  </div>
                </div>
              </section>

              {/* Interactive Searchable & Filterable Command Reference */}
              <section id="commands" className="border-b border-[var(--border-hairline)] bg-[var(--bg-surface)]">
                <div className="max-w-[1280px] mx-auto px-4 sm:px-6 lg:px-8 py-16 sm:py-20 space-y-8">
                  <div className="flex flex-col lg:flex-row lg:items-end lg:justify-between gap-6">
                    <div className="space-y-2">
                      <p className="text-xs font-medium text-[var(--accent-text)]">Command Reference</p>
                      <h2 className="font-display text-2xl sm:text-3xl font-bold text-[var(--ink-primary)] tracking-[-0.025em]">
                        Explore commands and copy usage examples.
                      </h2>
                    </div>

                    <div className="relative w-full lg:w-72">
                      <Search className="w-4 h-4 text-[var(--ink-muted)] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" aria-hidden="true" />
                      <input
                        type="text"
                        value={commandQuery}
                        onChange={(e) => setCommandQuery(e.target.value)}
                        placeholder="Search commands..."
                        className="swiss-input w-full h-10 pl-9 pr-3 rounded-md text-sm"
                      />
                    </div>
                  </div>

                  {/* Interactive Filter Tabs (functional buttons) */}
                  <div className="flex items-center gap-1 p-1 rounded-lg bg-[var(--bg-well)] border border-[var(--border-hairline)] overflow-x-auto w-fit max-w-full">
                    {FILTER_TABS.map((tab) => (
                      <button
                        key={tab.id}
                        type="button"
                        onClick={() => setCommandFilter(tab.id)}
                        className={`h-8 px-3.5 rounded-md text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                          commandFilter === tab.id
                            ? 'bg-[var(--bg-surface)] text-[var(--ink-primary)] shadow-sm'
                            : 'text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]'
                        }`}
                      >
                        {tab.label}
                      </button>
                    ))}
                  </div>

                  {/* Clean Hairline Command Table */}
                  <div className="overflow-x-auto border border-[var(--border-hairline)] rounded-lg bg-[var(--bg-surface)]">
                    <table className="w-full text-left border-collapse min-w-[680px]">
                      <thead>
                        <tr className="border-b border-[var(--border-hairline)] bg-[var(--bg-well)] text-xs font-medium text-[var(--ink-secondary)]">
                          <th className="py-3 px-4">Command</th>
                          <th className="py-3 px-4">Category</th>
                          <th className="py-3 px-4">Access</th>
                          <th className="py-3 px-4">Description</th>
                          <th className="py-3 px-4 text-right">Action</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[var(--border-hairline)] text-sm">
                        {filteredCommands.length === 0 ? (
                          <tr>
                            <td colSpan={5} className="py-10 px-4 text-center text-sm text-[var(--ink-secondary)]">
                              No commands match &ldquo;{commandQuery}&rdquo;. Try clearing your search filter.
                            </td>
                          </tr>
                        ) : (
                          filteredCommands.map((item) => (
                            <tr key={item.cmd} className="hover:bg-[var(--bg-well)]/60 transition-colors">
                              <td className="py-3.5 px-4 font-mono text-xs font-semibold text-[var(--ink-primary)] whitespace-nowrap">
                                {item.cmd}
                              </td>
                              <td className="py-3.5 px-4 text-xs text-[var(--ink-secondary)] whitespace-nowrap">
                                {item.categoryLabel}
                              </td>
                              <td className="py-3.5 px-4 text-xs text-[var(--ink-secondary)] whitespace-nowrap">
                                {item.access}
                              </td>
                              <td className="py-3.5 px-4 text-xs text-[var(--ink-secondary)] leading-relaxed max-w-[44ch]">
                                {item.description}
                              </td>
                              <td className="py-3.5 px-4 text-right whitespace-nowrap">
                                <button
                                  type="button"
                                  onClick={() => copyText(item.example, 'cmd')}
                                  className="swiss-btn-secondary h-8 px-2.5 rounded text-xs inline-flex items-center gap-1.5 cursor-pointer"
                                >
                                  {copiedCmd === item.example ? (
                                    <>
                                      <Check className="w-3.5 h-3.5 text-[var(--accent-primary)]" />
                                      <span>Copied</span>
                                    </>
                                  ) : (
                                    <>
                                      <Copy className="w-3.5 h-3.5" />
                                      <span>Copy</span>
                                    </>
                                  )}
                                </button>
                              </td>
                            </tr>
                          ))
                        )}
                      </tbody>
                    </table>
                  </div>
                </div>
              </section>

              {/* Railway Reliability & Live Health Panel */}
              <section id="status" className="border-b border-[var(--border-hairline)]">
                <div className="max-w-[1280px] mx-auto px-4 sm:px-6 lg:px-8 py-16 sm:py-20 space-y-10">
                  <div className="flex flex-col sm:flex-row sm:items-end sm:justify-between gap-4">
                    <div className="space-y-2">
                      <p className="text-xs font-medium text-[var(--accent-text)]">Railway Stability &amp; Runtime</p>
                      <h2 className="font-display text-2xl sm:text-3xl font-bold text-[var(--ink-primary)] tracking-[-0.025em]">
                        Hardened for continuous multi-day deployments.
                      </h2>
                    </div>
                    <button
                      type="button"
                      onClick={fetchHealth}
                      disabled={healthLoading}
                      className="swiss-btn-secondary h-9 px-4 rounded-md text-xs inline-flex items-center gap-2 whitespace-nowrap cursor-pointer disabled:opacity-60 w-fit"
                    >
                      <RefreshCw className={`w-3.5 h-3.5 ${healthLoading ? 'animate-spin' : ''}`} aria-hidden="true" />
                      <span>Refresh Status</span>
                    </button>
                  </div>

                  {/* Live Metrics Row from /api/health */}
                  <div className="swiss-surface rounded-xl overflow-hidden">
                    {healthError ? (
                      <div className="p-6 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 text-sm text-[var(--ink-secondary)]">
                        <span>Runtime health endpoint unavailable right now ({healthError}).</span>
                        <button
                          type="button"
                          onClick={fetchHealth}
                          className="swiss-btn-secondary h-8 px-3 rounded text-xs w-fit cursor-pointer"
                        >
                          Retry
                        </button>
                      </div>
                    ) : (
                      <div className="grid grid-cols-2 lg:grid-cols-4 divide-y lg:divide-y-0 lg:divide-x divide-[var(--border-hairline)]">
                        <div className="p-5 sm:p-6">
                          <p className="text-xs text-[var(--ink-secondary)]">Uptime</p>
                          <p className="font-mono text-xl font-bold text-[var(--ink-primary)] mt-1 tabular-nums">
                            {health?.uptimeFormatted || (healthLoading ? 'Loading...' : '—')}
                          </p>
                        </div>
                        <div className="p-5 sm:p-6">
                          <p className="text-xs text-[var(--ink-secondary)]">Active Sessions</p>
                          <p className="font-mono text-xl font-bold text-[var(--ink-primary)] mt-1 tabular-nums">
                            {typeof health?.activeSessionsCount === 'number' ? health.activeSessionsCount : '—'}
                          </p>
                        </div>
                        <div className="p-5 sm:p-6">
                          <p className="text-xs text-[var(--ink-secondary)]">Memory RSS</p>
                          <p className="font-mono text-xl font-bold text-[var(--ink-primary)] mt-1 tabular-nums">
                            {typeof health?.memoryRssMb === 'number' ? `${health.memoryRssMb} MB` : '—'}
                          </p>
                        </div>
                        <div className="p-5 sm:p-6">
                          <p className="text-xs text-[var(--ink-secondary)]">JS Heap Used</p>
                          <p className="font-mono text-xl font-bold text-[var(--ink-primary)] mt-1 tabular-nums">
                            {typeof health?.heapUsedMb === 'number' ? `${health.heapUsedMb} MB` : '—'}
                          </p>
                        </div>
                      </div>
                    )}
                  </div>

                  {/* Stability Architecture Grid */}
                  <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-6">
                    {STABILITY_ITEMS.map((item) => (
                      <div key={item.num} className="space-y-2 border-t border-[var(--border-hairline)] pt-5">
                        <p className="font-mono text-xs text-[var(--ink-muted)]">{item.num}</p>
                        <h3 className="font-display text-base font-semibold text-[var(--ink-primary)]">{item.title}</h3>
                        <p className="text-sm text-[var(--ink-secondary)] leading-relaxed">{item.desc}</p>
                      </div>
                    ))}
                  </div>
                </div>
              </section>
            </>
          )}
        </main>

        {/* Quiet Swiss Footer */}
        <footer className="bg-[var(--bg-surface)]">
          <div className="max-w-[1280px] mx-auto px-4 sm:px-6 lg:px-8 py-8 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4 text-xs text-[var(--ink-secondary)]">
            <div className="flex items-center gap-3">
              <span className="font-display font-bold text-sm text-[var(--ink-primary)]">ZAID MD</span>
              <span aria-hidden="true">·</span>
              <span>Powered By Zaid LTD.</span>
            </div>
            <div className="flex items-center gap-6">
              <a
                href="#pair"
                onClick={(e) => {
                  e.preventDefault();
                  navigate('/', '#pair');
                }}
                className="hover:text-[var(--ink-primary)] transition-colors whitespace-nowrap"
              >
                Pair
              </a>
              <a
                href="#capabilities"
                onClick={(e) => {
                  e.preventDefault();
                  navigate('/', '#capabilities');
                }}
                className="hover:text-[var(--ink-primary)] transition-colors whitespace-nowrap"
              >
                Capabilities
              </a>
              <a
                href="#commands"
                onClick={(e) => {
                  e.preventDefault();
                  navigate('/', '#commands');
                }}
                className="hover:text-[var(--ink-primary)] transition-colors whitespace-nowrap"
              >
                Commands
              </a>
              <button
                type="button"
                onClick={() => navigate('/settings')}
                className="hover:text-[var(--ink-primary)] transition-colors whitespace-nowrap cursor-pointer"
              >
                Settings Studio
              </button>
            </div>
          </div>
        </footer>
      </div>
    </MotionConfig>
  );
}

export default App;
