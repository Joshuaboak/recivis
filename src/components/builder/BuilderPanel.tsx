/**
 * BuilderPanel — the AI Builder: a small second chat that watches the Order
 * Assistant and fixes it.
 *
 * It reads the Order Assistant's conversation straight from the shared store,
 * so it sees each reply as it lands, along with the tool calls behind it and a
 * description of the controls the chat drew for it (the Builder cannot see the
 * screen, and the wrong control is the commonest complaint).
 *
 * With Watch on, every finished reply is sent for an automatic review. Most
 * come back clean and nothing is shown; a problem appears here as a finding
 * with an Apply button. Changes the Builder makes — knowledge entries, saved
 * scripts — are live from the Order Assistant's next message, and permanent:
 * they are rows in the database, listed under the Taught tab.
 *
 * Each turn streams its steps, so the window shows what the Builder is doing
 * while it does it. The thread itself is kept in localStorage (without
 * screenshots) so a reload does not lose the discussion.
 *
 * Renders nothing for an account without Builder access (see
 * lib/builder-access.ts); the server refuses those accounts regardless.
 */

'use client';

import { useState, useRef, useEffect, useCallback } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { Wrench, X, Send, Loader2, Eye, EyeOff, Check, ImagePlus } from 'lucide-react';
import { useAppStore } from '@/lib/store';
import { describeRender, renderInline } from '@/components/chat/ChatMessage';
import { SCRIPTS_CHANGED_EVENT } from '@/components/chat/ChatInterface';

interface BuilderMessage {
  role: 'user' | 'assistant';
  content: string;
  /** A screenshot sent with the message, as a data URL. Held in memory only. */
  image?: string;
  /** Raised by the automatic review rather than asked for. */
  finding?: boolean;
  /** The Builder changed knowledge or scripts in this turn. */
  changed?: boolean;
  /** What the Builder did to produce this reply, in order. */
  steps?: string[];
}

/** A saved knowledge entry or script, as the Taught tab lists it. */
interface TaughtEntry {
  id: number;
  title: string;
  content: string;
  enabled?: boolean;
}

const WATCH_KEY = 'recivis:builder:watch';
const THREAD_KEY = 'recivis:builder:thread';
/** Enough to pick the discussion back up; not an archive. */
const THREAD_LIMIT = 40;

function readThread(): BuilderMessage[] {
  if (typeof window === 'undefined') return [];
  try {
    const parsed = JSON.parse(window.localStorage.getItem(THREAD_KEY) || '[]');
    if (!Array.isArray(parsed)) return [];
    // Drop empty replies left behind by a failed turn.
    return parsed.filter((m) => m?.role === 'user' || String(m?.content || '').trim());
  } catch {
    return [];
  }
}

const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];
/** Matches the server's limit, less the growth from base64 encoding. */
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

const SUGGESTIONS = [
  'What went wrong in this conversation?',
  'What have you taught the assistant so far?',
  'What do people ask for most? Suggest scripts.',
];

function readWatch(): boolean {
  if (typeof window === 'undefined') return true;
  try {
    return window.localStorage.getItem(WATCH_KEY) !== 'off';
  } catch {
    return true;
  }
}

export default function BuilderPanel() {
  const chat = useAppStore((state) => state.messages);
  const chatBusy = useAppStore((state) => state.isLoading);

  const [access, setAccess] = useState(false);
  const [open, setOpen] = useState(false);
  const [watch, setWatch] = useState(readWatch);
  const [messages, setMessages] = useState<BuilderMessage[]>(readThread);
  const [view, setView] = useState<'chat' | 'taught'>('chat');
  const [taught, setTaught] = useState<{ knowledge: TaughtEntry[]; scripts: TaughtEntry[] }>({ knowledge: [], scripts: [] });
  /** What the Builder is doing right now, newest last. */
  const [steps, setSteps] = useState<string[]>([]);
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  const [reviewing, setReviewing] = useState(false);
  const [unread, setUnread] = useState(false);
  const [error, setError] = useState('');
  /** A screenshot staged for the next message. */
  const [image, setImage] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const attach = (file: File | null | undefined) => {
    if (!file) return;
    if (!IMAGE_TYPES.includes(file.type)) {
      setError('Screenshots must be PNG, JPG, WebP or GIF.');
      return;
    }
    if (file.size > MAX_IMAGE_BYTES) {
      setError('That image is over 5 MB. Crop it to the part that matters.');
      return;
    }
    const reader = new FileReader();
    reader.onload = () => { setImage(reader.result as string); setError(''); };
    reader.readAsDataURL(file);
  };

  const scrollRef = useRef<HTMLDivElement>(null);
  const reviewedId = useRef<string | null>(null);
  // Read by the review callback, which finishes long after it started.
  const openRef = useRef(open);
  useEffect(() => { openRef.current = open; }, [open]);

  useEffect(() => {
    fetch('/api/assistant-builder')
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => setAccess(data?.access === true))
      .catch(() => {});
  }, []);

  const loadTaught = useCallback(() => {
    fetch('/api/assistant-builder')
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (data) setTaught({ knowledge: data.knowledge || [], scripts: data.scripts || [] });
      })
      .catch(() => {});
  }, []);

  // Keep the thread across reloads. Screenshots stay out of storage: they are
  // large, and may show a customer's details.
  useEffect(() => {
    try {
      window.localStorage.setItem(
        THREAD_KEY,
        JSON.stringify(messages.slice(-THREAD_LIMIT).map((m) => ({ ...m, image: undefined })))
      );
    } catch {
      // Storage full or unavailable — the thread just does not outlive the page.
    }
  }, [messages]);

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: 'smooth' });
  }, [messages, sending, open, steps]);

  /** The Order Assistant's conversation, with what the Builder cannot see for itself. */
  const transcript = useCallback(
    () =>
      chat
        .filter((m) => !m.isStreaming && m.content)
        .map((m) => ({
          role: m.role,
          content: m.apiContent || m.content,
          ...(m.role === 'assistant' ? { render: describeRender(m.content), trace: m.trace } : {}),
        })),
    [chat]
  );

  const call = useCallback(
    async (body: Record<string, unknown>, onStep?: (text: string) => void) => {
      const unavailable = 'The AI Builder is unavailable right now.';
      const res = await fetch('/api/assistant-builder', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...body, transcript: transcript() }),
      });
      if (!res.ok || !res.body) {
        const data = await res.json().catch(() => null);
        throw new Error(data?.error || unavailable);
      }

      // Server-sent events: `step` as it works, then `done` or `error`.
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const events = buffer.split('\n\n');
        buffer = events.pop() || '';
        for (const raw of events) {
          if (!raw.startsWith('data: ')) continue;
          let event: { type?: string; text?: string; reply?: string; changed?: boolean; error?: string };
          try { event = JSON.parse(raw.slice(6)); } catch { continue; }
          if (event.type === 'step' && event.text) onStep?.(event.text);
          else if (event.type === 'done') return { reply: event.reply || '', changed: event.changed === true };
          else if (event.type === 'error') throw new Error(event.error || unavailable);
        }
      }
      throw new Error(unavailable);
    },
    [transcript]
  );

  // Automatic review of each finished Order Assistant reply.
  useEffect(() => {
    if (!access || !watch || chatBusy) return;
    const last = chat[chat.length - 1];
    // The greeting alone is not a reply to anything.
    if (!last || chat.length < 2 || last.role !== 'assistant' || last.isStreaming || !last.content) return;
    if (reviewedId.current === last.id) return;
    reviewedId.current = last.id;

    const review = async () => {
      setReviewing(true);
      try {
        const data = await call({ mode: 'review' });
        if (data.reply) {
          setMessages((prev) => [...prev, { role: 'assistant', content: data.reply, finding: true }]);
          if (!openRef.current) setUnread(true);
        }
      } catch (e) {
        // Said, not swallowed: a review that fails in silence looks exactly
        // like a review that found nothing. The server has already retried.
        setError(`Automatic review: ${e instanceof Error ? e.message : 'Something went wrong, please try again.'}`);
        if (!openRef.current) setUnread(true);
      }
      setReviewing(false);
    };
    review();
  }, [access, watch, chatBusy, chat, call]);

  const send = async (text: string) => {
    const ask = text.trim();
    // A screenshot on its own is a question: "what is wrong here?"
    if ((!ask && !image) || sending) return;

    const next: BuilderMessage[] = [
      ...messages,
      { role: 'user', content: ask, ...(image ? { image } : {}) },
    ];
    setMessages(next);
    setInput('');
    setImage(null);
    setSending(true);
    setError('');
    setSteps([]);

    const done: string[] = [];
    try {
      const data = await call(
        {
          mode: 'chat',
          messages: next.map(({ role, content, image: shot }) => ({ role, content, image: shot })),
        },
        (text) => { done.push(text); setSteps([...done]); }
      );
      setMessages([...next, { role: 'assistant', content: data.reply, changed: data.changed, steps: done }]);
      if (data.changed) {
        window.dispatchEvent(new Event(SCRIPTS_CHANGED_EVENT));
        loadTaught();
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'The AI Builder is unavailable right now.');
    }
    setSending(false);
    setSteps([]);
  };

  const toggleWatch = () => {
    const next = !watch;
    setWatch(next);
    try {
      window.localStorage.setItem(WATCH_KEY, next ? 'on' : 'off');
    } catch {
      // The choice simply does not outlive the page.
    }
  };

  if (!access) return null;

  return (
    <>
      {/* Launcher — beside the support launcher, not over it. */}
      <button
        onClick={() => { setOpen((o) => !o); setUnread(false); }}
        aria-label={open ? 'Close the AI Builder' : 'Open the AI Builder'}
        title="AI Builder"
        className="fixed bottom-6 right-20 z-40 w-12 h-12 flex items-center justify-center bg-csa-purple text-white rounded-full shadow-lg hover:opacity-90 transition-opacity cursor-pointer"
      >
        {open ? <X size={20} /> : <Wrench size={20} />}
        {unread && !open && (
          <span className="absolute -top-0.5 -right-0.5 w-3.5 h-3.5 bg-error border-2 border-csa-deep rounded-full" />
        )}
      </button>

      <AnimatePresence>
        {open && (
          <motion.div
            initial={{ opacity: 0, y: 12, scale: 0.98 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 12, scale: 0.98 }}
            transition={{ duration: 0.15 }}
            className="fixed bottom-24 right-6 z-40 w-[min(26rem,calc(100vw-3rem))] h-[min(36rem,calc(100vh-8rem))] flex flex-col bg-csa-dark border border-border rounded-xl shadow-2xl overflow-hidden"
          >
            <div className="flex items-center gap-2 px-4 py-3 border-b border-border-subtle flex-shrink-0">
              <Wrench size={16} className="text-csa-purple" />
              <span className="text-sm font-bold text-text-primary flex-1">AI Builder</span>
              {reviewing && <Loader2 size={12} className="animate-spin text-text-muted" />}
              <button
                onClick={toggleWatch}
                title={watch ? 'Reviewing every Order Assistant reply. Click to pause.' : 'Automatic review is paused. Click to resume.'}
                className={`flex items-center gap-1 text-[10px] font-semibold transition-colors cursor-pointer ${
                  watch ? 'text-csa-accent' : 'text-text-muted hover:text-text-primary'
                }`}
              >
                {watch ? <Eye size={12} /> : <EyeOff size={12} />}
                {watch ? 'Watching' : 'Paused'}
              </button>
              <button
                onClick={() => {
                  if (view === 'chat') loadTaught();
                  setView(view === 'chat' ? 'taught' : 'chat');
                }}
                title="Everything saved permanently: knowledge entries and scripts"
                className={`text-[10px] font-semibold transition-colors cursor-pointer ${
                  view === 'taught' ? 'text-csa-accent' : 'text-text-muted hover:text-text-primary'
                }`}
              >
                {view === 'taught' ? 'Back to chat' : 'Taught'}
              </button>
              {view === 'chat' && messages.length > 0 && (
                <button
                  onClick={() => { setMessages([]); setError(''); }}
                  className="text-[10px] font-semibold text-text-muted hover:text-text-primary transition-colors cursor-pointer"
                >
                  Clear
                </button>
              )}
            </div>

            <div ref={scrollRef} className="flex-1 overflow-y-auto px-4 py-3 space-y-3">
              {view === 'taught' ? (
                <>
                  <p className="text-[11px] text-text-muted leading-relaxed">
                    Saved in the portal database. These stay until changed, across sessions and
                    deploys, for every user. Ask me in chat to reword, switch off or delete one by its number.
                  </p>
                  {([['Knowledge', taught.knowledge], ['Scripts', taught.scripts]] as const).map(([label, entries]) => (
                    <div key={label} className="space-y-1.5">
                      <p className="text-[10px] font-bold uppercase tracking-wider text-text-muted pt-1">
                        {label} ({entries.length})
                      </p>
                      {entries.length === 0 && <p className="text-xs text-text-muted">Nothing saved yet.</p>}
                      {entries.map((entry) => (
                        <div
                          key={entry.id}
                          className={`text-xs rounded-lg px-3 py-2 bg-surface border border-border-subtle ${
                            entry.enabled === false ? 'opacity-50' : ''
                          }`}
                        >
                          <p className="font-semibold text-text-primary">
                            #{entry.id} {entry.title}
                            {entry.enabled === false && <span className="text-text-muted font-normal"> — switched off</span>}
                          </p>
                          <p className="text-text-secondary whitespace-pre-wrap mt-1">{entry.content}</p>
                        </div>
                      ))}
                    </div>
                  ))}
                </>
              ) : messages.length === 0 ? (
                <>
                  <p className="text-xs text-text-secondary leading-relaxed">
                    I watch the Order Assistant and flag problems as they happen. Tell me what it
                    got wrong and I will fix it — changes apply from its next message and are
                    saved permanently.
                  </p>
                  <div className="space-y-1.5 pt-1">
                    {SUGGESTIONS.map((s) => (
                      <button
                        key={s}
                        onClick={() => send(s)}
                        className="w-full text-left px-3 py-2 text-xs text-text-secondary bg-surface border border-border-subtle rounded-lg hover:border-csa-accent/40 hover:text-text-primary transition-colors cursor-pointer"
                      >
                        {s}
                      </button>
                    ))}
                  </div>
                </>
              ) : (
                messages.map((message, i) => (
                  <div
                    key={i}
                    className={`text-xs leading-relaxed rounded-lg px-3 py-2 whitespace-pre-wrap ${
                      message.role === 'user'
                        ? 'bg-csa-accent/15 text-text-primary ml-6'
                        : message.finding
                          ? 'bg-warning/10 border border-warning/30 text-text-secondary mr-2'
                          : 'bg-surface text-text-secondary mr-2'
                    }`}
                  >
                    {message.finding && (
                      <p className="text-[10px] font-bold uppercase tracking-wider text-warning mb-1">Finding</p>
                    )}
                    {message.image && (
                      // eslint-disable-next-line @next/next/no-img-element -- a data URL, not an asset
                      <img src={message.image} alt="Screenshot" className="max-h-40 rounded-md border border-border-subtle mb-1.5" />
                    )}
                    {message.role === 'assistant' ? renderInline(message.content) : message.content}
                    {message.steps && message.steps.length > 0 && (
                      <details className="mt-2 text-[10px] text-text-muted">
                        <summary className="cursor-pointer hover:text-text-primary">
                          {message.steps.length} steps taken
                        </summary>
                        <ol className="mt-1 space-y-0.5 pl-3 list-decimal">
                          {message.steps.map((s, si) => <li key={si}>{s}</li>)}
                        </ol>
                      </details>
                    )}
                    {message.changed && (
                      <p className="flex items-center gap-1 text-[10px] font-semibold text-success mt-2">
                        <Check size={11} /> Saved permanently — live from the assistant&apos;s next message
                      </p>
                    )}
                    {message.finding && (
                      <button
                        onClick={() => send('Apply the fix you proposed in your last finding.')}
                        disabled={sending}
                        className="mt-2 px-2.5 py-1 text-[10px] font-semibold text-csa-accent bg-csa-accent/10 border border-csa-accent/30 rounded-md hover:bg-csa-accent/20 transition-colors disabled:opacity-40 cursor-pointer"
                      >
                        Apply fix
                      </button>
                    )}
                  </div>
                ))
              )}

              {view === 'chat' && sending && (
                <div className="text-xs text-text-muted space-y-1">
                  {steps.slice(0, -1).map((s, si) => (
                    <p key={si} className="flex items-start gap-1.5 opacity-60">
                      <Check size={11} className="mt-0.5 flex-shrink-0" /> {s}
                    </p>
                  ))}
                  <p className="flex items-start gap-1.5 text-text-secondary">
                    <Loader2 size={11} className="animate-spin mt-0.5 flex-shrink-0" />
                    {steps[steps.length - 1] || 'Starting'}
                  </p>
                </div>
              )}
              {error && <p className="text-xs text-error">{error}</p>}
            </div>

            {image && (
              <div className="flex items-center gap-2 px-3 pt-2 flex-shrink-0">
                {/* eslint-disable-next-line @next/next/no-img-element -- a data URL, not an asset */}
                <img src={image} alt="Screenshot to send" className="h-12 rounded-md border border-border-subtle" />
                <span className="text-[10px] text-text-muted flex-1">Screenshot attached</span>
                <button
                  onClick={() => setImage(null)}
                  aria-label="Remove screenshot"
                  className="text-text-muted hover:text-error transition-colors cursor-pointer"
                >
                  <X size={14} />
                </button>
              </div>
            )}

            <div
              className="flex items-end gap-2 px-3 py-3 border-t border-border-subtle flex-shrink-0"
              onDragOver={(e) => e.preventDefault()}
              onDrop={(e) => { e.preventDefault(); attach(e.dataTransfer.files[0]); }}
            >
              <input
                ref={fileRef}
                type="file"
                accept={IMAGE_TYPES.join(',')}
                className="hidden"
                onChange={(e) => { attach(e.target.files?.[0]); e.target.value = ''; }}
              />
              <button
                onClick={() => fileRef.current?.click()}
                aria-label="Attach a screenshot"
                title="Attach a screenshot — or paste one, or drop it here"
                className="w-8 h-8 flex items-center justify-center text-text-muted border border-border-subtle rounded-lg hover:text-csa-accent hover:border-csa-accent transition-colors cursor-pointer flex-shrink-0"
              >
                <ImagePlus size={14} />
              </button>
              <textarea
                value={input}
                onChange={(e) => setInput(e.target.value)}
                onPaste={(e) => {
                  const pasted = Array.from(e.clipboardData.files).find((f) => f.type.startsWith('image/'));
                  if (pasted) { e.preventDefault(); attach(pasted); }
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault();
                    send(input);
                  }
                }}
                rows={2}
                placeholder="Describe what to fix, or paste a screenshot..."
                className="flex-1 resize-none bg-csa-dark border border-border-subtle px-3 py-2 text-xs text-text-primary placeholder-text-muted/50 outline-none focus:border-csa-accent rounded-lg max-h-28"
              />
              <button
                onClick={() => send(input)}
                disabled={sending || (!input.trim() && !image)}
                aria-label="Send"
                className="w-8 h-8 flex items-center justify-center bg-csa-accent text-white rounded-lg disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer flex-shrink-0"
              >
                <Send size={14} />
              </button>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </>
  );
}
