'use client';

import { useState } from 'react';
import { Send, Hash, Calendar, DollarSign, X, FileCheck } from 'lucide-react';

interface LineItemFormProps {
  defaults: {
    quantity: number;
    startDate: string;
    endDate: string;
    price: string;
    currency: string;
  };
  onSubmit: (values: string) => void;
  disabled?: boolean;
}

/**
 * The message a submitted line sends to the assistant.
 *
 * Always the values in the fields, edited or not. An untouched price used to
 * go back as "Price: default", which the assistant read as the catalogue price
 * and so billed list price over a PO price the form had been pre-filled with.
 */
export function lineItemMessage(
  values: { quantity: number; startDate: string; endDate: string; price: string },
  prefilledPrice: string
): string {
  return [
    `Quantity: ${values.quantity}`,
    `Start date: ${values.startDate}`,
    `End date: ${values.endDate}`,
    // A price field cleared by mistake falls back to what the form opened with.
    `Price: ${values.price.trim() || prefilledPrice}`,
  ].join('\n');
}

export default function LineItemForm({ defaults, onSubmit, disabled }: LineItemFormProps) {
  const [quantity, setQuantity] = useState(defaults.quantity);
  const [startDate, setStartDate] = useState(defaults.startDate);
  const [endDate, setEndDate] = useState(defaults.endDate);
  const [price, setPrice] = useState(defaults.price);
  const [submitted, setSubmitted] = useState(false);
  const [dismissed, setDismissed] = useState(false);

  if (dismissed) return null;

  const handleSubmit = () => {
    onSubmit(lineItemMessage({ quantity, startDate, endDate, price }, defaults.price));
    setSubmitted(true);
  };

  // What was sent, read-only. This used to be "Create Order" and "Add Line
  // Item" buttons, which stayed live under an old message and could create the
  // order from dates the conversation had since moved on from. The assistant's
  // next reply carries those choices now, on the summary they apply to.
  if (submitted) {
    return (
      <div className="mt-4 flex items-center gap-3 px-4 py-3 bg-surface border-2 border-border-subtle rounded-xl text-sm text-text-secondary">
        <FileCheck size={16} className="text-success flex-shrink-0" />
        <span>
          Quantity {quantity} · {startDate} to {endDate} · {defaults.currency}{price}
        </span>
      </div>
    );
  }

  return (
    <div className="mt-4 bg-surface border-2 border-border-subtle rounded-2xl p-5 space-y-4 relative">
      {/* Remove button */}
      {!disabled && (
        <button
          onClick={() => {
            setDismissed(true);
            onSubmit('Skip this line item');
          }}
          className="absolute top-3 right-3 w-7 h-7 flex items-center justify-center text-text-muted hover:text-error hover:bg-error/10 rounded-lg transition-colors cursor-pointer"
          title="Remove line item"
        >
          <X size={16} />
        </button>
      )}

      <div className="grid grid-cols-2 gap-4">
        {/* Quantity */}
        <div>
          <label className="flex items-center gap-1.5 text-xs font-semibold text-text-muted uppercase tracking-wider mb-1.5">
            <Hash size={12} />
            Quantity
          </label>
          <input
            type="number"
            min={1}
            value={quantity}
            onChange={(e) => setQuantity(Math.max(1, parseInt(e.target.value) || 1))}
            disabled={disabled}
            className="w-full bg-csa-dark border-2 border-border-subtle rounded-xl px-3 py-2.5 text-sm text-text-primary outline-none focus:border-csa-accent transition-colors disabled:opacity-50"
          />
        </div>

        {/* Price */}
        <div>
          <label className="flex items-center gap-1.5 text-xs font-semibold text-text-muted uppercase tracking-wider mb-1.5">
            <DollarSign size={12} />
            Price ({defaults.currency})
          </label>
          <input
            type="text"
            value={price}
            onChange={(e) => setPrice(e.target.value)}
            disabled={disabled}
            className="w-full bg-csa-dark border-2 border-border-subtle rounded-xl px-3 py-2.5 text-sm text-text-primary outline-none focus:border-csa-accent transition-colors disabled:opacity-50"
          />
        </div>

        {/* Start Date */}
        <div>
          <label className="flex items-center gap-1.5 text-xs font-semibold text-text-muted uppercase tracking-wider mb-1.5">
            <Calendar size={12} />
            Start Date
          </label>
          <input
            type="date"
            value={toIsoDate(startDate)}
            onChange={(e) => setStartDate(toAuDate(e.target.value))}
            disabled={disabled}
            className="w-full bg-csa-dark border-2 border-border-subtle rounded-xl px-3 py-2.5 text-sm text-text-primary outline-none focus:border-csa-accent transition-colors disabled:opacity-50 [color-scheme:dark]"
          />
          <p className="text-[10px] text-text-muted mt-1">{startDate}</p>
        </div>

        {/* End Date */}
        <div>
          <label className="flex items-center gap-1.5 text-xs font-semibold text-text-muted uppercase tracking-wider mb-1.5">
            <Calendar size={12} />
            End Date
          </label>
          <input
            type="date"
            value={toIsoDate(endDate)}
            onChange={(e) => setEndDate(toAuDate(e.target.value))}
            disabled={disabled}
            className="w-full bg-csa-dark border-2 border-border-subtle rounded-xl px-3 py-2.5 text-sm text-text-primary outline-none focus:border-csa-accent transition-colors disabled:opacity-50 [color-scheme:dark]"
          />
          <p className="text-[10px] text-text-muted mt-1">{endDate}</p>
        </div>
      </div>

      <button
        onClick={handleSubmit}
        disabled={disabled}
        className="flex items-center gap-2 px-5 py-2.5 bg-csa-accent text-white text-sm font-semibold rounded-xl hover:bg-csa-primary transition-colors disabled:opacity-40 cursor-pointer"
      >
        <Send size={14} />
        Submit Line Item
      </button>
    </div>
  );
}

/** Convert DD/MM/YYYY to YYYY-MM-DD for date input */
function toIsoDate(auDate: string): string {
  const match = auDate.match(/(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (!match) return '';
  return `${match[3]}-${match[2].padStart(2, '0')}-${match[1].padStart(2, '0')}`;
}

/** Convert YYYY-MM-DD to DD/MM/YYYY for display */
function toAuDate(isoDate: string): string {
  if (!isoDate) return '';
  const [y, m, d] = isoDate.split('-');
  return `${d}/${m}/${y}`;
}
