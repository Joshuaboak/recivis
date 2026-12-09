/**
 * chat-ui.ts — the controls the Order Assistant asks for, stated outright.
 *
 * The chat used to decide what to draw by reading the model's prose: a numbered
 * list whose items mentioned "name" or "account" became a form of text boxes, a
 * shorter one became buttons, and a sentence ending "is this correct?" grew
 * Yes/No. That guesses wrong in both directions — a list of accounts to pick
 * from contains the word "account", so it came out as text boxes.
 *
 * So the assistant now says what it wants, in a fenced block:
 *
 *     ```ui
 *     {"type":"choice","options":["Single User (SU)","Multi User (MU)"]}
 *     ```
 *
 * A message with a valid block is drawn from its blocks and nothing is guessed.
 * A message with none falls back to the old reading, so replies written before
 * this, and a model that forgets, still work as they did.
 *
 * Kept free of React so the parsing can be tested where the rest of the suite
 * runs.
 */

export type UiFieldType = 'text' | 'email' | 'country' | 'number' | 'date' | 'select';

export interface UiField {
  label: string;
  type: UiFieldType;
  value: string;
  placeholder: string;
  required: boolean;
  options: string[];
}

/** A button that opens a portal page instead of sending a message. */
export interface UiLink {
  label: string;
  href: string;
}

export type ChoiceOption = string | UiLink;

export type UiSpec =
  | { type: 'choice'; options: ChoiceOption[] }
  | { type: 'link_button'; label: string; href: string }
  | { type: 'form'; fields: UiField[]; submit: string }
  | { type: 'confirm'; yes: string; no: string; yesMessage: string; noMessage: string }
  | { type: 'line_item'; quantity: number; startDate: string; endDate: string; price: string; currency: string };

export type ContentPart =
  | { kind: 'text'; text: string }
  | { kind: 'ui'; spec: UiSpec }
  /** A ui block that could not be used. Drawn as nothing; reported to the Builder. */
  | { kind: 'invalid'; raw: string; reason: string };

const UI_BLOCK = /```ui[ \t]*\r?\n([\s\S]*?)```/g;
const FIELD_TYPES = new Set<UiFieldType>(['text', 'email', 'country', 'number', 'date', 'select']);

const MAX_OPTIONS = 24;
const MAX_FIELDS = 16;

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : typeof value === 'number' ? String(value) : '';
}

function stringList(value: unknown, max: number): string[] {
  if (!Array.isArray(value)) return [];
  return value.map(text).filter(Boolean).slice(0, max);
}

/**
 * The portal pages a control may open: an order, a customer, a lead, the
 * licence list and the orders list. A relative path and nothing else — no
 * host, no protocol-relative `//`, no query string — so a control can never
 * send the reader somewhere the model made up.
 */
export function isAllowedPortalHref(href: string): boolean {
  return /^\/(?:(?:orders|accounts|leads)\/\d+|orders|assets)$/.test(href);
}

/** A usable spec, or the reason it is not one. */
export function parseUiSpec(raw: string): UiSpec | string {
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(raw);
  } catch {
    return 'not valid JSON';
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return 'not a JSON object';

  switch (data.type) {
    case 'choice': {
      const options: ChoiceOption[] = [];
      for (const entry of Array.isArray(data.options) ? data.options.slice(0, MAX_OPTIONS) : []) {
        if (entry && typeof entry === 'object') {
          const label = text((entry as Record<string, unknown>).label);
          const href = text((entry as Record<string, unknown>).href);
          if (!label) continue;
          if (href && !isAllowedPortalHref(href)) return `"${href.slice(0, 80)}" is not a portal page a button may open`;
          options.push(href ? { label, href } : label);
        } else if (text(entry)) {
          options.push(text(entry));
        }
      }
      if (options.length < 2) return 'a choice needs at least two options';
      return { type: 'choice', options };
    }

    case 'link_button': {
      const label = text(data.label);
      const href = text(data.href);
      if (!label) return 'a link button needs a label';
      if (!isAllowedPortalHref(href)) return `"${href.slice(0, 80)}" is not a portal page a button may open`;
      return { type: 'link_button', label, href };
    }

    case 'form': {
      if (!Array.isArray(data.fields)) return 'a form needs a fields array';
      const fields: UiField[] = [];
      for (const entry of data.fields.slice(0, MAX_FIELDS) as Array<Record<string, unknown>>) {
        const label = text(entry?.label);
        if (!label) return 'every form field needs a label';
        const options = stringList(entry.options, MAX_OPTIONS);
        let type = FIELD_TYPES.has(entry.type as UiFieldType) ? (entry.type as UiFieldType) : 'text';
        // A select with nothing to select from is a text box.
        if (type === 'select' && options.length < 2) type = 'text';
        fields.push({
          label,
          type,
          value: text(entry.value),
          placeholder: text(entry.placeholder),
          required: entry.required !== false,
          options,
        });
      }
      if (fields.length === 0) return 'a form needs at least one field';
      return { type: 'form', fields, submit: text(data.submit) || 'Submit' };
    }

    case 'confirm': {
      const yes = text(data.yes) || 'Yes';
      const no = text(data.no) || 'No';
      return {
        type: 'confirm',
        yes,
        no,
        yesMessage: text(data.yesMessage) || yes,
        noMessage: text(data.noMessage) || no,
      };
    }

    case 'line_item': {
      const quantity = Number(data.quantity);
      return {
        type: 'line_item',
        quantity: Number.isFinite(quantity) && quantity > 0 ? Math.floor(quantity) : 1,
        startDate: text(data.startDate),
        endDate: text(data.endDate),
        price: text(data.price).replace(/[^\d.]/g, '') || '0',
        currency: text(data.currency) || '$',
      };
    }

    default:
      return `unknown control type "${text(data.type) || 'none'}"`;
  }
}

/** A reply as the prose and controls it is made of, in order. */
export function splitUiBlocks(content: string): ContentPart[] {
  const parts: ContentPart[] = [];
  let lastIndex = 0;

  for (const match of content.matchAll(UI_BLOCK)) {
    const before = content.slice(lastIndex, match.index);
    if (before.trim()) parts.push({ kind: 'text', text: before });

    const spec = parseUiSpec(match[1]);
    parts.push(
      typeof spec === 'string'
        ? { kind: 'invalid', raw: match[1].trim(), reason: spec }
        : { kind: 'ui', spec }
    );
    lastIndex = (match.index ?? 0) + match[0].length;
  }

  const rest = content.slice(lastIndex);
  if (rest.trim() || parts.length === 0) parts.push({ kind: 'text', text: rest });
  return parts;
}

/**
 * A reply as it should look while it is still arriving.
 *
 * A ui block is drawn only once its closing fence is in, so an unfinished one
 * — and the first few characters of a fence that may be starting — is held
 * back rather than shown as raw JSON. Finished blocks stay, and are drawn.
 */
export function streamingText(content: string): string {
  let text = content.replace(/<crm-lookups>[\s\S]*$/, '');
  const open = text.lastIndexOf('```ui');
  // Reuses the block pattern: a fence, a line break, anything, a closing fence.
  if (open !== -1 && !new RegExp(UI_BLOCK.source).test(text.slice(open))) {
    text = text.slice(0, open);
  }
  // "`", "``", "```" or "```u" at the very end may be a ui fence beginning.
  // (Backticks that close a finished block are not one, and stay.)
  if (new RegExp(UI_BLOCK.source + '\\s*$').test(text)) return text.trimEnd();
  return text.replace(/`{1,3}u?$/, '').trimEnd();
}

/** Whether a reply states its own controls, which switches the guessing off. */
export function hasUiControls(parts: ContentPart[]): boolean {
  return parts.some((part) => part.kind === 'ui');
}

const TRAILING_ORDER_LINK = /^(?:#{1,6}\s+)?\[([^\]]+)\]\((\/orders\/\d+)\)$/;

/**
 * A reply that ends with a link to an order on a line of its own — plain, or
 * as a heading such as "### [Open order →](/orders/123)" — has that line drawn
 * as the same large button a link_button block gives. This is the fallback for
 * replies that do not state the button; when the reply states one for the same
 * order, the line is dropped so there is one button and not two.
 */
export function liftTrailingOrderLink(parts: ContentPart[]): ContentPart[] {
  const last = parts[parts.length - 1];
  if (!last || last.kind !== 'text') return parts;

  const lines = last.text.trimEnd().split('\n');
  const match = lines[lines.length - 1].trim().match(TRAILING_ORDER_LINK);
  if (!match) return parts;

  const label = match[1].replace(/\*\*/g, '').trim();
  const href = match[2];
  const rest = lines.slice(0, -1).join('\n');
  const stated = parts.some(
    (part) => part.kind === 'ui' && part.spec.type === 'link_button' && part.spec.href === href
  );

  const lifted: ContentPart[] = parts.slice(0, -1);
  if (rest.trim()) lifted.push({ kind: 'text', text: rest });
  if (!stated && label) lifted.push({ kind: 'ui', spec: { type: 'link_button', label, href } });
  return lifted;
}

/**
 * Whether a confirm block is left undrawn. In a message that also holds a
 * line item form, the form is what has to be answered: a "Create Order" beside
 * it would create the order from the values as they were before any edit.
 */
export function confirmYieldsToLineItem(parts: ContentPart[]): boolean {
  return parts.some((part) => part.kind === 'ui' && part.spec.type === 'line_item');
}
