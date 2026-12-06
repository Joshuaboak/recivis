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

export type UiSpec =
  | { type: 'choice'; options: string[] }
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
      const options = stringList(data.options, MAX_OPTIONS);
      if (options.length < 2) return 'a choice needs at least two options';
      return { type: 'choice', options };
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

/** Whether a reply states its own controls, which switches the guessing off. */
export function hasUiControls(parts: ContentPart[]): boolean {
  return parts.some((part) => part.kind === 'ui');
}
