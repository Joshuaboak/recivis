/**
 * CreateEvaluationModal — Create an evaluation licence for an account/prospect.
 *
 * The user picks the product and, if they may extend evaluations, how long it
 * runs. The CRM decides which licences that product's evaluation is made of
 * (Civil Site Design Plus is two) and creates them; no email is sent, so the
 * result says to send the key from the licence afterwards.
 *
 * Permission-gated: canCreateEvaluations, canExtendEvaluations (for > 30 days).
 */

'use client';

import { useState, useEffect } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { X, Loader2, Calendar, Beaker, CheckCircle2 } from 'lucide-react';

interface CreateEvaluationModalProps {
  accountId: string;
  accountName: string;
  canExtend: boolean;
  onSuccess: () => void;
  onClose: () => void;
}

// Names are the ones the CRM function expects.
const EVAL_PRODUCTS = [
  { code: 'CSD', label: 'Civil Site Design' },
  { code: 'CSP', label: 'Civil Site Design Plus' },
  { code: 'STR', label: 'Stringer' },
  { code: 'CEZ', label: 'Corridor EZ' },
];

const EVAL_DAYS = [30, 60, 90, 120];

export default function CreateEvaluationModal({
  accountId,
  accountName,
  canExtend,
  onSuccess,
  onClose,
}: CreateEvaluationModalProps) {
  const [product, setProduct] = useState('');
  const [days, setDays] = useState(30);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState('');
  const [created, setCreated] = useState<{ message: string; partial: boolean } | null>(null);

  // Once something has been created the parent has to reload, however the
  // dialog is dismissed.
  const close = created ? onSuccess : onClose;

  useEffect(() => {
    const handleEsc = (e: KeyboardEvent) => { if (e.key === 'Escape') close(); };
    document.addEventListener('keydown', handleEsc);
    return () => document.removeEventListener('keydown', handleEsc);
  }, [close]);

  const handleCreate = async () => {
    if (!product) return;
    setCreating(true);
    setError('');

    try {
      const res = await fetch('/api/evaluations', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ accountId, product, days }),
      });

      const data = await res.json();
      if (!res.ok) {
        setError(data.error || 'Failed to create evaluation');
        setCreating(false);
        return;
      }

      setCreated({ message: data.message || 'Evaluation created.', partial: data.partial === true });
      setCreating(false);
    } catch {
      setError('Failed to create evaluation');
      setCreating(false);
    }
  };

  return (
    // The overlay scrolls and the panel is capped, so a short viewport can still
    // reach Create at the bottom of the form.
    <div className="fixed inset-0 z-50 flex items-center justify-center overflow-y-auto py-8">
      <div className="absolute inset-0 bg-black/60 backdrop-blur-sm" onClick={close} />
      <motion.div
        initial={{ opacity: 0, scale: 0.95, y: 20 }}
        animate={{ opacity: 1, scale: 1, y: 0 }}
        exit={{ opacity: 0, scale: 0.95, y: 20 }}
        className="relative my-auto bg-csa-dark border border-border rounded-2xl shadow-2xl w-full max-w-md mx-4 max-h-[calc(100vh-4rem)] overflow-y-auto"
      >
        {/* Header */}
        <div className="flex items-center justify-between px-5 py-4 border-b border-border-subtle">
          <div className="flex items-center gap-2">
            <Beaker size={18} className="text-success" />
            <h2 className="text-base font-bold text-text-primary">Create Evaluation</h2>
          </div>
          <button onClick={close} className="w-8 h-8 flex items-center justify-center rounded-lg hover:bg-surface-raised transition-colors cursor-pointer">
            <X size={16} className="text-text-muted" />
          </button>
        </div>

        {created ? (
          <>
            <div className="px-5 py-6 space-y-3">
              <div className="flex items-start gap-2">
                <CheckCircle2 size={18} className={`mt-0.5 shrink-0 ${created.partial ? 'text-warning' : 'text-success'}`} />
                <p className="text-sm text-text-primary">{created.message}</p>
              </div>
              <p className="text-xs text-text-muted">
                The licence can take a minute to show in the Evaluations list. To email the key, open the
                licence there and use Send Key.
              </p>
            </div>
            <div className="flex items-center justify-end px-5 py-4 border-t border-border-subtle">
              <button
                onClick={onSuccess}
                className="px-4 py-2 text-xs font-semibold text-white bg-success border border-success/50 rounded-xl hover:bg-success/90 transition-colors cursor-pointer"
              >
                Done
              </button>
            </div>
          </>
        ) : (
          <>
        <div className="px-5 py-4 space-y-4">
          {/* Account */}
          <div>
            <label className="text-[10px] uppercase font-bold text-text-muted tracking-wider">Account</label>
            <p className="text-sm text-text-primary font-semibold">{accountName}</p>
          </div>

          {/* Product Selector */}
          <div>
            <label className="text-[10px] uppercase font-bold text-text-muted tracking-wider mb-1.5 block">Product</label>
            <div className="grid grid-cols-2 gap-2">
              {EVAL_PRODUCTS.map(p => (
                <button
                  key={p.code}
                  type="button"
                  onClick={() => setProduct(p.label)}
                  className={`px-3 py-2.5 text-xs font-semibold rounded-xl border transition-all cursor-pointer text-left ${
                    product === p.label
                      ? 'bg-success/15 border-success/40 text-success ring-1 ring-success/20'
                      : 'bg-surface border-border-subtle text-text-secondary hover:border-border hover:bg-surface-raised'
                  }`}
                >
                  <span className="block">{p.label}</span>
                  <span className="block text-[10px] font-mono text-text-muted mt-0.5">{p.code}</span>
                </button>
              ))}
            </div>
            {product === 'Civil Site Design Plus' && (
              <p className="mt-2 text-[11px] text-text-muted">Creates two licences: the software key and the AI Enablement key.</p>
            )}
          </div>

          {/* Length */}
          <div>
            <label className="text-[10px] uppercase font-bold text-text-muted tracking-wider flex items-center gap-1.5 mb-1.5">
              <Calendar size={11} /> Length
            </label>
            {canExtend ? (
              <div className="flex gap-2">
                {EVAL_DAYS.map(d => (
                  <button
                    key={d}
                    type="button"
                    onClick={() => setDays(d)}
                    className={`px-3 py-2 text-xs font-semibold rounded-lg border transition-all cursor-pointer ${
                      days === d
                        ? 'bg-success/15 border-success/40 text-success ring-1 ring-success/20'
                        : 'bg-surface border-border-subtle text-text-secondary hover:border-border hover:bg-surface-raised'
                    }`}
                  >
                    {d} days
                  </button>
                ))}
              </div>
            ) : (
              <>
                <p className="text-sm text-text-primary">30 days</p>
                <p className="text-[10px] text-text-muted mt-1">Contact admin for longer evaluations.</p>
              </>
            )}
          </div>

          {/* Error */}
          <AnimatePresence>
            {error && (
              <motion.p initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} className="text-xs text-error">
                {error}
              </motion.p>
            )}
          </AnimatePresence>
        </div>

        {/* Footer */}
        <div className="flex items-center justify-end gap-2 px-5 py-4 border-t border-border-subtle">
          <button
            onClick={onClose}
            className="px-4 py-2 text-xs font-semibold text-text-muted bg-surface-raised border border-border-subtle rounded-xl cursor-pointer"
          >
            Cancel
          </button>
          <button
            onClick={handleCreate}
            disabled={creating || !product}
            className="flex items-center gap-2 px-4 py-2 text-xs font-semibold text-white bg-success border border-success/50 rounded-xl hover:bg-success/90 transition-colors cursor-pointer disabled:opacity-50"
          >
            {creating ? <Loader2 size={14} className="animate-spin" /> : <Beaker size={14} />}
            {creating ? 'Creating...' : 'Create Evaluation'}
          </button>
        </div>
          </>
        )}
      </motion.div>
    </div>
  );
}
