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
 * scripts — are live from the Order Assistant's next message.
 *
 * Renders nothing for an account without Builder access (see
 * lib/builder-access.ts); the server refuses those accounts regardless.
 */

'use client';

import { useState, useRef, useEffect, useCallback } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { Wrench, X, Send, Loader2, Eye, EyeOff, Check } from 'lucide-react';
import { useAppStore } from '@/lib/store';
import { describeRender, renderInline } from '@/components/chat/ChatMessage';
import { SCRIPTS_CHANGED_EVENT } from '@/components/chat/ChatInterface';

interface BuilderMessage {
  role: 'user' | 'assistant';
  content: string;
  /** Raised by the automatic review rather than asked for. */
  finding?: boolean;
  /** The Builder changed knowledge or scripts in this turn. */
  changed?: boolean;
}

const WATCH_KEY = 'recivis:builder:watch';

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
  const [messages, setMessages] = useState<BuilderMessage[]>([]);
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  const [reviewing, setReviewing] = useState(false);
  const [unread, setUnread] = useState(false);
  const [error, setError] = useState('');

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

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: 'smooth' });
  }, [messages, sending, open]);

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
    async (body: Record<string, unknown>) => {
      const res = await fetch('/api/assistant-builder', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...body, transcript: transcript() }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'The AI Builder is unavailable right now.');
      return data as { reply: string; changed: boolean };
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
      } catch {
        // A failed review is not worth interrupting anyone for.
      }
      setReviewing(false);
    };
    review();
  }, [access, watch, chatBusy, chat, call]);

  const send = async (text: string) => {
    const ask = text.trim();
    if (!ask || sending) return;

    const next: BuilderMessage[] = [...messages, { role: 'user', content: ask }];
    setMessages(next);
    setInput('');
    setSending(true);
    setError('');

    try {
      const data = await call({
        mode: 'chat',
        messages: next.map(({ role, content }) => ({ role, content })),
      });
      setMessages([...next, { role: 'assistant', content: data.reply, changed: data.changed }]);
      if (data.changed) window.dispatchEvent(new Event(SCRIPTS_CHANGED_EVENT));
    } catch (e) {
      setError(e instanceof Error ? e.message : 'The AI Builder is unavailable right now.');
    }
    setSending(false);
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
              {messages.length > 0 && (
                <button
                  onClick={() => { setMessages([]); setError(''); }}
                  className="text-[10px] font-semibold text-text-muted hover:text-text-primary transition-colors cursor-pointer"
                >
                  Clear
                </button>
              )}
            </div>

            <div ref={scrollRef} className="flex-1 overflow-y-auto px-4 py-3 space-y-3">
              {messages.length === 0 ? (
                <>
                  <p className="text-xs text-text-secondary leading-relaxed">
                    I watch the Order Assistant and flag problems as they happen. Tell me what it
                    got wrong and I will fix it — changes apply from its next message.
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
                    {message.role === 'assistant' ? renderInline(message.content) : message.content}
                    {message.changed && (
                      <p className="flex items-center gap-1 text-[10px] font-semibold text-success mt-2">
                        <Check size={11} /> Applied — live from the assistant&apos;s next message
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

              {sending && (
                <div className="flex items-center gap-2 text-xs text-text-muted">
                  <Loader2 size={12} className="animate-spin" /> Working...
                </div>
              )}
              {error && <p className="text-xs text-error">{error}</p>}
            </div>

            <div className="flex items-end gap-2 px-3 py-3 border-t border-border-subtle flex-shrink-0">
              <textarea
                value={input}
                onChange={(e) => setInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault();
                    send(input);
                  }
                }}
                rows={2}
                placeholder="Describe what to fix, or ask what happened..."
                className="flex-1 resize-none bg-csa-dark border border-border-subtle px-3 py-2 text-xs text-text-primary placeholder-text-muted/50 outline-none focus:border-csa-accent rounded-lg max-h-28"
              />
              <button
                onClick={() => send(input)}
                disabled={sending || !input.trim()}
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
