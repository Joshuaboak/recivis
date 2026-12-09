'use client';

import { motion } from 'framer-motion';
import { Bot, User, CheckCircle, Pencil, X, Plus, Trash2, AlertTriangle, RotateCcw } from 'lucide-react';
import type { ChatMessage } from '@/lib/types';
import { useAppStore } from '@/lib/store';
import LineItemForm from './LineItemForm';
import DataForm, { parseFieldList } from './DataForm';
import POAttachment from './POAttachment';
import { GuardedLink } from '@/components/GuardedLink';
import {
  splitUiBlocks,
  hasUiControls,
  liftTrailingOrderLink,
  confirmYieldsToLineItem,
  streamingText,
  type UiSpec,
} from '@/lib/chat-ui';

/**
 * The order id in a message, when that message is one the PO drop zone belongs
 * under — a created order or a set PO number, not a question about one.
 *
 * Both link shapes are read. The assistant used to name an order only by its
 * CRM URL, and that URL is what this looked for; it links to the portal now, so
 * a portal path has to count as well or the drop zone would vanish the moment
 * the links changed.
 */
const ORDER_ID_PATTERNS = [
  // Portal path — a markdown link, or the href of a link_button block. The
  // reply is searched whole, ui blocks included, so either is found.
  /\/orders\/(\d+)/i,
  /\/Invoices\/(\d+)/,  // CRM URL — older replies, and CSA staff
];

function detectInvoiceForAttachment(content: string): string | null {
  const lower = content.toLowerCase();

  const linkMatch = ORDER_ID_PATTERNS.map(re => content.match(re)).find(Boolean);
  if (!linkMatch) return null;

  const poWasSet = (
    lower.includes('po number has been') ||
    lower.includes('po number set') ||
    lower.includes('po updated') ||
    lower.includes('purchase_order') ||
    lower.includes('invoice created') ||
    lower.includes('invoice updated') ||
    lower.includes('would you like to attach')
  );

  // Do NOT trigger on "do you have a PO number?" — that's asking, not confirming
  const isAsking = lower.includes('do you have a po') || lower.includes('do you have a purchase order');
  if (isAsking && !poWasSet) return null;
  if (!poWasSet) return null;

  return linkMatch[1];
}

type PromptType = 'confirm_create' | 'yes_no_proceed' | 'yes_no' | null;

/** Detect what kind of actionable prompt is at the end of the message */
function detectPromptType(content: string): PromptType {
  const lower = content.toLowerCase();
  const tail = lower.slice(-300);

  // Invoice creation / line item confirmation
  if (
    tail.includes('does this look correct') ||
    tail.includes('confirm to create') ||
    tail.includes('create this invoice') ||
    tail.includes('ready to create') ||
    tail.includes('confirm?') ||
    tail.includes('add another line item') ||
    tail.includes('another line item, or') ||
    tail.includes('(y/n)')
  ) {
    return 'confirm_create';
  }

  // Proceed / continue type questions
  if (
    tail.includes('shall we proceed') ||
    tail.includes('shall i proceed') ||
    tail.includes('would you like to proceed') ||
    tail.includes('proceed with') ||
    tail.includes('shall i continue') ||
    tail.includes('want to continue') ||
    tail.includes('move on to') ||
    tail.includes('go ahead')
  ) {
    return 'yes_no_proceed';
  }

  // Generic yes/no questions — must be specific binary questions, not open-ended
  if (
    tail.includes('is this correct?') ||
    tail.includes('is that correct?') ||
    tail.includes('is that right?') ||
    tail.includes('correct contact for') ||
    tail.includes('does that look right') ||
    tail.includes('sound right?') ||
    tail.includes('look good?') ||
    tail.includes('are you sure') ||
    tail.includes('add another line item') ||
    tail.includes('add another?')
  ) {
    return 'yes_no';
  }

  return null;
}

/** Detect if message contains a line item details prompt and extract defaults */
function detectLineItemPrompt(content: string): { quantity: number; startDate: string; endDate: string; price: string; currency: string } | null {
  const lower = content.toLowerCase();
  if (!(lower.includes('quantity') && lower.includes('start date') && lower.includes('price'))) {
    return null;
  }

  // Extract defaults from the message text
  const qtyMatch = content.match(/(?:default[:\s]*|Quantity[?:]*\s*\(default[:\s]*)\s*(\d+)/i);
  const startMatch = content.match(/(?:Start date|start)[?:]*\s*\(?default[^)]*?(\d{1,2}\/\d{1,2}\/\d{4})/i);
  const endMatch = content.match(/(?:End date|end)[?:]*\s*\(?default[^)]*?(\d{1,2}\/\d{1,2}\/\d{4})/i);
  const currMatch = content.match(/([€$£]|EUR|USD|AUD|GBP|NZD)/i);

  // Try multiple price patterns: "€1,850.00", "Unit Price: €1,850", "default: €1,850", "— €1,850.00"
  const pricePatterns = [
    /(?:Unit Price|List Price|list price)[:\s]*[€$£]?([\d,]+\.?\d*)/i,
    /(?:price|Price)[?:]*\s*\(?default[:\s]*[€$£]?([\d,]+\.?\d*)/i,
    /[—\-–]\s*[€$£]([\d,]+\.?\d*)/,
    /[€$£]([\d,]+\.?\d{2})/,
  ];
  let priceVal = '0';
  for (const pat of pricePatterns) {
    const m = content.match(pat);
    if (m?.[1]) {
      priceVal = m[1].replace(/,/g, '');
      break;
    }
  }

  const today = new Date();
  const todayStr = `${String(today.getDate()).padStart(2, '0')}/${String(today.getMonth() + 1).padStart(2, '0')}/${today.getFullYear()}`;
  const endDefault = new Date(today.getTime() + 364 * 24 * 60 * 60 * 1000);
  const endStr = `${String(endDefault.getDate()).padStart(2, '0')}/${String(endDefault.getMonth() + 1).padStart(2, '0')}/${endDefault.getFullYear()}`;

  let currSymbol = '€';
  if (currMatch) {
    const c = currMatch[1];
    if (c === '$' || c === 'USD' || c === 'AUD' || c === 'NZD') currSymbol = '$';
    else if (c === '£' || c === 'GBP') currSymbol = '£';
    else currSymbol = '€';
  }

  return {
    quantity: parseInt(qtyMatch?.[1] || '1'),
    startDate: startMatch?.[1] || todayStr,
    endDate: endMatch?.[1] || endStr,
    price: priceVal,
    currency: currSymbol,
  };
}

/** Get button config for each prompt type */
function getPromptButtons(type: PromptType): { primary: { label: string; message: string; icon: string }; secondary: { label: string; message: string; icon: string } } | null {
  switch (type) {
    case 'confirm_create':
      return {
        primary: { label: 'Create Order', message: 'Yes, create the invoice', icon: 'check' },
        secondary: { label: 'Add Line Item', message: 'Add another line item', icon: 'plus' },
      };
    case 'yes_no_proceed':
      return {
        primary: { label: 'Yes, proceed', message: 'Yes, proceed', icon: 'check' },
        secondary: { label: 'No', message: 'No', icon: 'x' },
      };
    case 'yes_no':
      return {
        primary: { label: 'Yes', message: 'Yes', icon: 'check' },
        secondary: { label: 'No', message: 'No', icon: 'x' },
      };
    default:
      return null;
  }
}

interface ChatMessageProps {
  message: ChatMessage;
  index: number;
  /**
   * True once anything has been said after this message. Its controls then
   * belong to a question that has been answered, and are drawn switched off:
   * an old "Create Order" must not still be live under a superseded summary.
   */
  stale?: boolean;
}

/** The large button that opens a portal page. */
const LINK_BUTTON_CLASS =
  'inline-flex items-center justify-center px-6 py-3.5 bg-csa-accent text-white text-base font-bold rounded-xl hover:bg-csa-primary transition-colors';

/** Added to a button that sends a message, for when its message is stale. */
const OFF = ' disabled:opacity-40 disabled:cursor-not-allowed disabled:pointer-events-none';

/**
 * Detect if a block of numbered lines looks like selectable options
 * (short lines, typically choices like "1. Civil Site Design (CSD)")
 */
function looksLikeOptions(items: string[]): boolean {
  if (items.length < 2 || items.length > 6) return false;
  const avgLen = items.reduce((s, l) => s + l.length, 0) / items.length;
  if (avgLen > 60) return false;

  // If items look like form field labels (data collection), NOT selectable options
  const fieldIndicators = /\b(name|email|address|country|phone|number|date|price|details|notes|account|contact|company|quantity)\b/i;
  const fieldCount = items.filter((item) => fieldIndicators.test(item)).length;
  if (fieldCount >= items.length * 0.5) return false; // 50%+ are field-like = not options

  return true;
}

/**
 * What the chat drew for a reply, in words — for the AI Builder, which cannot
 * see the screen. "stated" controls came from a ui block the assistant wrote;
 * "guessed" ones were inferred from its prose, which is where the wrong control
 * comes from. Mirrors the rendering below; change them together.
 */
export function describeRender(content: string): string[] {
  const stated = splitUiBlocks(content);
  const parts = liftTrailingOrderLink(stated);
  const drawn: string[] = [];

  for (const part of parts) {
    if (part.kind === 'invalid') drawn.push(`ui block ignored (${part.reason})`);
    if (part.kind !== 'ui') continue;
    const spec = part.spec;
    if (spec.type === 'choice') {
      const links = spec.options.filter((option) => typeof option !== 'string').length;
      drawn.push(`stated: ${spec.options.length} choice buttons${links ? ` (${links} open a page)` : ''}`);
    }
    else if (spec.type === 'form') drawn.push(`stated: form (${spec.fields.map((f) => `${f.label}:${f.type}`).join(', ')})`);
    else if (spec.type === 'confirm') {
      drawn.push(
        confirmYieldsToLineItem(parts)
          ? `confirm buttons (${spec.yes} / ${spec.no}) NOT drawn: the line item form in the same message has to be submitted first`
          : `stated: confirm buttons (${spec.yes} / ${spec.no})`
      );
    }
    else if (spec.type === 'link_button') {
      drawn.push(
        stated.includes(part)
          ? `stated: link button "${spec.label}" opening ${spec.href}`
          : `guessed: closing order link drawn as a large button "${spec.label}" opening ${spec.href}`
      );
    }
    else drawn.push('stated: line item form');
  }

  if (!hasUiControls(stated)) {
    const lines = content.split('\n');
    let i = 0;
    while (i < lines.length) {
      if (!lines[i].match(/^\d+\.\s/)) { i++; continue; }
      const items: string[] = [];
      while (i < lines.length && lines[i].match(/^\d+\.\s/)) {
        items.push(lines[i].replace(/^\d+\.\s/, ''));
        i++;
      }
      if (parseFieldList(items)) drawn.push(`guessed: numbered list of ${items.length} drawn as a form of text boxes`);
      else if (looksLikeOptions(items)) drawn.push(`guessed: numbered list of ${items.length} drawn as buttons`);
      else drawn.push(`guessed: numbered list of ${items.length} drawn as plain text`);
    }
    const lineItem = detectLineItemPrompt(content);
    if (lineItem) drawn.push('guessed: line item form (quantity, dates, price)');
    const prompt = detectPromptType(content);
    if (prompt && !(lineItem && prompt === 'confirm_create')) drawn.push(`guessed: ${prompt} buttons from the closing sentence`);
  }

  if (detectInvoiceForAttachment(content)) drawn.push('PO attachment drop zone');
  return drawn.length > 0 ? drawn : ['text only, no controls'];
}

/**
 * `guess` turns numbered lists into forms or buttons by reading them. It is
 * off for a reply that states its own controls.
 */
function renderMarkdown(
  content: string,
  onOptionClick?: (text: string) => void,
  guess = true,
  onFormSubmit = onOptionClick
) {
  const lines = content.split('\n');
  const elements: React.ReactElement[] = [];
  let i = 0;
  let key = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Table detection
    if (line.includes('|') && i + 1 < lines.length && lines[i + 1]?.match(/^\|[\s\-:|]+\|/)) {
      const tableLines: string[] = [];
      while (i < lines.length && lines[i].includes('|')) {
        tableLines.push(lines[i]);
        i++;
      }
      elements.push(renderTable(tableLines, key++, onOptionClick));
      continue;
    }

    // Headers
    if (line.startsWith('### ')) {
      elements.push(
        <h3 key={key++} className="text-base font-bold text-text-primary mt-3 mb-1">
          {renderInline(line.slice(4))}
        </h3>
      );
      i++;
      continue;
    }
    if (line.startsWith('## ')) {
      elements.push(
        <h2 key={key++} className="text-lg font-bold text-text-primary mt-4 mb-1">
          {renderInline(line.slice(3))}
        </h2>
      );
      i++;
      continue;
    }

    // Blockquote
    if (line.startsWith('> ')) {
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i].startsWith('> ')) {
        quoteLines.push(lines[i].slice(2));
        i++;
      }
      elements.push(
        <div key={key++} className="border-l-4 border-csa-accent rounded-r-lg pl-4 py-2 my-2 bg-csa-accent/5">
          {quoteLines.map((ql, qi) => (
            <p key={qi} className="text-sm text-text-secondary">
              {renderInline(ql)}
            </p>
          ))}
        </div>
      );
      continue;
    }

    // List items
    if (line.match(/^[\-\*] /)) {
      const listItems: string[] = [];
      while (i < lines.length && lines[i].match(/^[\-\*] /)) {
        listItems.push(lines[i].replace(/^[\-\*] /, ''));
        i++;
      }
      elements.push(
        <ul key={key++} className="space-y-1 my-2">
          {listItems.map((item, li) => (
            <li key={li} className="flex items-start gap-2 text-sm text-text-secondary">
              <span className="text-csa-accent mt-1.5 w-1.5 h-1.5 rounded-full bg-csa-accent flex-shrink-0" />
              {renderInline(item)}
            </li>
          ))}
        </ul>
      );
      continue;
    }

    // Numbered list — detect if these are clickable options
    if (line.match(/^\d+\.\s/)) {
      const listItems: string[] = [];
      const rawLines: string[] = [];
      while (i < lines.length && lines[i].match(/^\d+\.\s/)) {
        rawLines.push(lines[i]);
        listItems.push(lines[i].replace(/^\d+\.\s/, ''));
        i++;
      }

      // Check if it's a data collection form (field labels)
      const formFields = guess && onFormSubmit ? parseFieldList(listItems) : null;
      if (formFields && onFormSubmit) {
        // Render as editable form
        elements.push(
          <DataForm
            key={key++}
            fields={formFields}
            onSubmit={onFormSubmit}
          />
        );
      } else if (guess && looksLikeOptions(listItems) && onOptionClick) {
        // Render as clickable buttons
        elements.push(
          <div key={key++} className="flex flex-wrap gap-2 my-3">
            {listItems.map((item, li) => {
              const cleanLabel = item.replace(/\*\*/g, '');
              return (
                <button
                  key={li}
                  onClick={() => onOptionClick(cleanLabel)}
                  className="px-4 py-2.5 text-sm font-semibold text-left bg-surface-raised border border-border-subtle rounded-xl hover:border-csa-accent hover:bg-csa-accent/10 text-text-secondary hover:text-csa-accent transition-all duration-150 group"
                >
                  <span className="text-csa-accent mr-2 opacity-60 group-hover:opacity-100">
                    {li + 1}.
                  </span>
                  {renderInline(item)}
                </button>
              );
            })}
          </div>
        );
      } else {
        // Regular numbered list
        elements.push(
          <ol key={key++} className="space-y-1 my-2">
            {listItems.map((item, li) => (
              <li key={li} className="flex items-start gap-3 text-sm text-text-secondary">
                <span className="text-csa-accent font-bold text-xs mt-0.5 flex-shrink-0 w-5 text-right">
                  {li + 1}.
                </span>
                {renderInline(item)}
              </li>
            ))}
          </ol>
        );
      }
      continue;
    }

    // Empty line
    if (line.trim() === '') {
      elements.push(<div key={key++} className="h-2" />);
      i++;
      continue;
    }

    // Regular paragraph
    elements.push(
      <p key={key++} className="text-sm text-text-secondary leading-relaxed">
        {renderInline(line)}
      </p>
    );
    i++;
  }

  return <>{elements}</>;
}

/**
 * A path inside the portal, and not a protocol-relative URL like
 * `//evil.example` which only looks like one.
 */
function isPortalPath(href: string): boolean {
  return href.startsWith('/') && !href.startsWith('//');
}

export function renderInline(text: string): (string | React.ReactElement)[] {
  const parts: (string | React.ReactElement)[] = [];
  const regex = /(\*\*(.+?)\*\*)|(\[(.+?)\]\((.+?)\))|(`(.+?)`)/g;
  let lastIndex = 0;
  let match;
  let partKey = 0;

  while ((match = regex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      parts.push(text.slice(lastIndex, match.index));
    }

    if (match[1]) {
      parts.push(
        <strong key={partKey++} className="font-bold text-text-primary">
          {match[2]}
        </strong>
      );
    } else if (match[3]) {
      const [, , , , label, href] = match;
      if (isPortalPath(href)) {
        // Stays in the portal: navigating rather than opening a tab keeps the
        // sidebar, the session and any half-finished work, and the
        // external-link icon would be a lie.
        parts.push(
          <GuardedLink
            key={partKey++}
            href={href}
            className="text-csa-accent hover:text-csa-highlight underline underline-offset-2"
          >
            {label}
          </GuardedLink>
        );
      } else {
        // Anything else renders as its label and nothing more. One destination
        // is legitimate — a page in this portal — and everything else is
        // either somewhere the reader cannot get into or somewhere the model
        // made up. It has invented plausible URLs that lead nowhere, and a link
        // is the one piece of output a reader cannot sanity-check before acting
        // on it, so the rest is not a link however confident it looks.
        parts.push(label);
      }
    } else if (match[6]) {
      parts.push(
        <code key={partKey++} className="px-1.5 py-0.5 bg-surface-raised text-csa-highlight text-xs font-mono rounded">
          {match[7]}
        </code>
      );
    }

    lastIndex = match.index + match[0].length;
  }

  if (lastIndex < text.length) {
    parts.push(text.slice(lastIndex));
  }

  return parts.length > 0 ? parts : [text];
}

function exportTableToExcel(headers: string[], rows: string[][]) {
  // Dynamic import to keep bundle size down
  import('xlsx').then((XLSX) => {
    const wsData = [headers, ...rows];
    const ws = XLSX.utils.aoa_to_sheet(wsData);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Report');

    const now = new Date();
    const filename = `recivis-export-${now.getFullYear()}${String(now.getMonth()+1).padStart(2,'0')}${String(now.getDate()).padStart(2,'0')}-${String(now.getHours()).padStart(2,'0')}${String(now.getMinutes()).padStart(2,'0')}.xlsx`;
    XLSX.writeFile(wb, filename);
  });
}

function renderTable(lines: string[], key: number, onOptionClick?: (text: string) => void) {
  const headers = lines[0]
    .split('|')
    .map((h) => h.trim())
    .filter(Boolean);

  const rows = lines.slice(2).map((line) =>
    line
      .split('|')
      .map((c) => c.trim())
      .filter(Boolean)
  );

  const showExport = rows.length >= 6;
  // Detect line item tables (has Product column + small row count) — show trash icons
  const isLineItemTable = headers.some((h) => /product/i.test(h)) && rows.length <= 10 && rows.length >= 1;

  return (
    <div key={key} className="my-3 -mx-1 sm:-mx-4 md:-mx-8 lg:-mx-16">
      {showExport && (
        <div className="flex justify-end mb-2 px-1 sm:px-4 md:px-8 lg:px-16">
          <button
            onClick={() => exportTableToExcel(headers, rows)}
            className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-csa-accent bg-csa-accent/10 border border-csa-accent/30 rounded-lg hover:bg-csa-accent/20 transition-colors cursor-pointer"
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
            Export to Excel
          </button>
        </div>
      )}
      <div className="overflow-x-auto border border-border-subtle rounded-xl">
        <table className="w-full">
          <thead>
            <tr className="bg-surface-raised">
              {headers.map((h, hi) => (
                <th key={hi} className="whitespace-nowrap">{h}</th>
              ))}
              {isLineItemTable && <th className="w-10"></th>}
            </tr>
          </thead>
          <tbody>
            {rows.map((row, ri) => (
              <tr key={ri}>
                {row.map((cell, ci) => (
                  <td key={ci} className="text-text-secondary">
                    {renderInline(cell)}
                  </td>
                ))}
                {isLineItemTable && onOptionClick && (
                  <td className="w-10 text-center">
                    <button
                      onClick={() => onOptionClick(`Remove line item ${ri + 1}`)}
                      className="p-1.5 text-text-muted hover:text-error hover:bg-error/10 rounded-lg transition-colors cursor-pointer"
                      title="Remove line item"
                    >
                      <Trash2 size={14} />
                    </button>
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export default function ChatMessageComponent({ message, index, stale = false }: ChatMessageProps) {
  const { addMessage, isLoading } = useAppStore();
  const isUser = message.role === 'user';
  // While a reply is arriving, an unfinished ui block is held back.
  const body = message.isStreaming ? streamingText(message.content) : message.content;
  const isStreaming = message.isStreaming && !body;

  if (isStreaming) return null;

  // `via` records how the answer was given, so the action log can tell a
  // clicked option from a filled form from something typed.
  // `messageId` says which message the control sits on; the server refuses a
  // submission from any message but the latest reply.
  const send = (text: string, via: 'button' | 'form') => {
    if (isLoading || stale) return;
    window.dispatchEvent(new CustomEvent('recivis-send-message', { detail: { text, via, messageId: message.id } }));
  };
  const handleOptionClick = (text: string) => send(text, 'button');
  const handleFormSubmit = (text: string) => send(text, 'form');

  const statedParts = splitUiBlocks(body);
  // A reply that states its controls is drawn from them alone.
  const explicit = hasUiControls(statedParts);
  const parts = liftTrailingOrderLink(statedParts);
  const locked = isLoading || stale;
  // Guessed controls are not drawn at all on a stale message: the list they
  // were read from shows as the plain list it is.
  // Nor while the reply is still arriving — half a list is not a question yet.
  const guess = !explicit && !stale && !message.isStreaming;
  const guessedLineItem = guess && !isLoading ? detectLineItemPrompt(message.content) : null;
  const attached = message.poAttachment;

  const renderControl = (spec: UiSpec, key: number) => {
    switch (spec.type) {
      case 'choice':
        return (
          <div key={key} className="flex flex-wrap gap-2 my-3">
            {spec.options.map((option, oi) =>
              typeof option === 'string' ? (
                <button
                  key={oi}
                  onClick={() => handleOptionClick(option)}
                  disabled={stale}
                  className={"px-4 py-2.5 text-sm font-semibold text-left bg-surface-raised border border-border-subtle rounded-xl hover:border-csa-accent hover:bg-csa-accent/10 text-text-secondary hover:text-csa-accent transition-all duration-150 cursor-pointer" + OFF}
                >
                  {option}
                </button>
              ) : (
                // Opens a page and sends nothing, so it stays usable on an
                // old message, as a link in the prose does.
                <GuardedLink
                  key={oi}
                  href={option.href}
                  className="px-4 py-2.5 text-sm font-semibold bg-csa-accent/15 border border-csa-accent/40 rounded-xl text-csa-accent hover:bg-csa-accent/25 transition-all duration-150"
                >
                  {option.label}
                </GuardedLink>
              )
            )}
          </div>
        );
      case 'form':
        return (
          <DataForm
            key={key}
            fields={spec.fields.map((field, fi) => ({
              label: field.label,
              cleanLabel: field.label,
              key: `field_${fi}`,
              defaultValue: field.value,
              placeholder: field.placeholder,
              type: field.type,
              required: field.required,
              options: field.options,
            }))}
            onSubmit={handleFormSubmit}
            disabled={locked}
            submitLabel={spec.submit}
          />
        );
      case 'confirm':
        if (confirmYieldsToLineItem(parts)) return null;
        return (
          <div key={key} className="flex gap-3 mt-4">
            <button
              onClick={() => handleOptionClick(spec.yesMessage)}
              disabled={stale}
              className={"flex items-center gap-2 px-5 py-2.5 bg-success/15 border-2 border-success/30 rounded-xl text-success text-sm font-semibold hover:bg-success/25 hover:border-success/50 transition-all cursor-pointer" + OFF}
            >
              <CheckCircle size={16} />
              {spec.yes}
            </button>
            <button
              onClick={() => handleOptionClick(spec.noMessage)}
              disabled={stale}
              className={"flex items-center gap-2 px-5 py-2.5 bg-surface-raised border-2 border-border-subtle rounded-xl text-text-secondary text-sm font-semibold hover:border-csa-accent hover:text-csa-accent transition-all cursor-pointer" + OFF}
            >
              <X size={16} />
              {spec.no}
            </button>
          </div>
        );
      case 'line_item':
        return (
          <LineItemForm
            key={key}
            defaults={spec}
            onSubmit={handleFormSubmit}
            disabled={locked}
          />
        );
      case 'link_button':
        return (
          <div key={key} className="mt-4">
            <GuardedLink href={spec.href} className={LINK_BUTTON_CLASS}>
              {spec.label}
            </GuardedLink>
          </div>
        );
    }
  };

  return (
    <motion.div
      initial={{ opacity: 0, y: 12 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.3, delay: Math.min(index * 0.02, 0.1) }}
      className={`flex gap-3 py-3 ${isUser ? 'flex-row-reverse' : ''}`}
    >
      {/* Avatar */}
      <div
        className={`w-8 h-8 rounded-xl flex items-center justify-center flex-shrink-0 ${
          isUser ? 'bg-csa-purple' : 'bg-csa-accent'
        }`}
      >
        {isUser ? (
          <User size={16} className="text-white" />
        ) : (
          <Bot size={16} className="text-white" />
        )}
      </div>

      {/* Content */}
      <div
        className={`flex-1 max-w-[85%] ${
          isUser
            ? 'bg-csa-primary/30 border-r-4 border-csa-accent rounded-l-lg px-4 py-3'
            : 'px-1 py-1'
        }`}
      >
        {isUser ? (
          <p className="text-sm text-text-primary">{message.content}</p>
        ) : (
          <div className="space-y-1">
            {/* How the automatic attach of an uploaded PO went — first, so the
                reply reads: attached, then the order, then the way to open it. */}
            {attached && (attached.ok ? (
              <div className="mb-3 flex items-center gap-3 px-4 py-3 bg-success/10 border-2 border-success/30 rounded-xl">
                <CheckCircle size={18} className="text-success flex-shrink-0" />
                <span className="text-sm text-success font-semibold">{attached.fileName} attached</span>
              </div>
            ) : (
              <div className="mb-3 flex items-start gap-3 px-4 py-3 bg-error/10 border-2 border-error/30 rounded-xl">
                <AlertTriangle size={18} className="text-error flex-shrink-0 mt-0.5" />
                <span className="text-sm text-error font-semibold">
                  {attached.fileName} was NOT attached to this order{attached.error ? ` (${attached.error})` : ''}. Add it with the box below.
                </span>
              </div>
            ))}
            {parts.map((part, pi) =>
              part.kind === 'text' ? (
                <div key={pi} className="space-y-1">
                  {renderMarkdown(part.text, stale ? undefined : handleOptionClick, guess, stale ? undefined : handleFormSubmit)}
                </div>
              ) : part.kind === 'ui' ? (
                renderControl(part.spec, pi)
              ) : null
            )}
          </div>
        )}

        {/* A turn that failed before anything was saved: one click sends the
            same message again, so nobody has to retype it or hunt for the
            button it came from. */}
        {!isUser && message.failed && !stale && !isLoading && (
          <button
            onClick={() => window.dispatchEvent(new CustomEvent('recivis-retry', { detail: { messageId: message.id } }))}
            className="mt-3 flex items-center gap-2 px-5 py-2.5 bg-csa-accent text-white text-sm font-semibold rounded-xl hover:bg-csa-primary transition-colors cursor-pointer"
          >
            <RotateCcw size={14} />
            Try again
          </button>
        )}

        {/* Line item form — shown when Claude asks for quantity/dates/price */}
        {!isUser && guessedLineItem && (
          <LineItemForm
            defaults={guessedLineItem}
            onSubmit={handleFormSubmit}
            disabled={isLoading}
          />
        )}

        {/* Action buttons — shown when Claude asks yes/no or confirmation questions */}
        {!isUser && !isLoading && guess && (() => {
          const promptType = detectPromptType(message.content);
          // Beside a line item form, "Create Order" would create the order
          // from the values as they were before the form was touched.
          if (guessedLineItem && promptType === 'confirm_create') return null;
          const buttons = getPromptButtons(promptType);
          if (!buttons) return null;
          return (
            <div className="flex gap-3 mt-4">
              <button
                onClick={() => handleOptionClick(buttons.primary.message)}
                className="flex items-center gap-2 px-5 py-2.5 bg-success/15 border-2 border-success/30 rounded-xl text-success text-sm font-semibold hover:bg-success/25 hover:border-success/50 transition-all cursor-pointer"
              >
                <CheckCircle size={16} />
                {buttons.primary.label}
              </button>
              <button
                onClick={() => handleOptionClick(buttons.secondary.message)}
                className="flex items-center gap-2 px-5 py-2.5 bg-surface-raised border-2 border-border-subtle rounded-xl text-text-secondary text-sm font-semibold hover:border-csa-accent hover:text-csa-accent transition-all cursor-pointer"
              >
                {buttons.secondary.icon === 'edit' ? <Pencil size={16} /> : buttons.secondary.icon === 'plus' ? <Plus size={16} /> : <X size={16} />}
                {buttons.secondary.label}
              </button>
            </div>
          );
        })()}

        {/* PO Attachment zone — shown when invoice is created or PO number mentioned */}
        {/* Not on a stale message, and not where the uploaded PO has already
            been attached automatically — that would attach it twice. Where the
            automatic attach failed, it is offered whatever the reply says. */}
        {!isUser && !isLoading && !stale && !attached?.ok && (() => {
          const invoiceId = attached ? attached.invoiceId : detectInvoiceForAttachment(message.content);
          if (!invoiceId) return null;
          return (
            <POAttachment
              invoiceId={invoiceId}
              onComplete={handleOptionClick}
            />
          );
        })()}

        {/* Timestamp */}
        <p className={`text-[10px] text-text-muted mt-2 ${isUser ? 'text-right' : ''}`}>
          {new Date(message.timestamp).toLocaleTimeString('en-AU', {
            hour: '2-digit',
            minute: '2-digit',
          })}
        </p>
      </div>
    </motion.div>
  );
}
