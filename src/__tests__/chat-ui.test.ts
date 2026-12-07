/**
 * Tests for the controls the Order Assistant states, and for who may teach it.
 *
 * The chat used to guess a control from the assistant's prose, and guessed
 * wrong often enough to be the main complaint about it. These pin down the
 * replacement: a stated block is drawn as stated, a broken one is drawn as
 * nothing rather than as something surprising, and a reply with no block still
 * behaves exactly as it did.
 */
import { describe, it, expect, vi } from 'vitest';

vi.mock('@/lib/db', () => ({ query: vi.fn(), initDB: vi.fn() }));

import { splitUiBlocks, hasUiControls, parseUiSpec, isAllowedPortalHref, liftTrailingOrderLink, confirmYieldsToLineItem } from '@/lib/chat-ui';
import { describeRender } from '@/components/chat/ChatMessage';
import { builderAccessAllowed } from '@/lib/builder-access';
import { knowledgeAsPrompt, type KnowledgeEntry } from '@/lib/assistant-store';

const block = (json: string) => '```ui\n' + json + '\n```';

describe('stated controls', () => {
  it('reads a choice and keeps the prose around it', () => {
    const parts = splitUiBlocks(`Which account?\n\n${block('{"type":"choice","options":["Northbridge Civil","Northbridge Civil Pty Ltd"]}')}`);
    expect(parts.map((p) => p.kind)).toEqual(['text', 'ui']);
    expect(hasUiControls(parts)).toBe(true);
    expect(parts[1]).toMatchObject({ spec: { type: 'choice', options: ['Northbridge Civil', 'Northbridge Civil Pty Ltd'] } });
  });

  it('fills in form field defaults', () => {
    const spec = parseUiSpec('{"type":"form","fields":[{"label":"Email address","type":"email"},{"label":"Reseller","required":false}]}');
    expect(spec).toMatchObject({
      type: 'form',
      submit: 'Submit',
      fields: [
        { label: 'Email address', type: 'email', required: true, value: '' },
        { label: 'Reseller', type: 'text', required: false },
      ],
    });
  });

  it('downgrades a select with nothing to select from', () => {
    const spec = parseUiSpec('{"type":"form","fields":[{"label":"Licence model","type":"select","options":["Perpetual"]}]}');
    expect(spec).toMatchObject({ fields: [{ type: 'text' }] });
  });

  it('labels confirm buttons with what they send', () => {
    expect(parseUiSpec('{"type":"confirm","yes":"Create Order","no":"Change something"}')).toMatchObject({
      yesMessage: 'Create Order',
      noMessage: 'Change something',
    });
  });

  it.each([
    ['{"type":"choice","options":["Only one"]}', 'at least two'],
    ['{"type":"form","fields":[{"type":"email"}]}', 'label'],
    ['{"type":"slider"}', 'unknown control'],
    ['{not json', 'JSON'],
  ])('rejects %s', (json, reason) => {
    expect(parseUiSpec(json)).toContain(reason);
  });

  it('draws nothing for a broken block, and does not switch guessing off', () => {
    const parts = splitUiBlocks(`Pick one.\n\n${block('{"type":"choice"}')}`);
    expect(parts[1].kind).toBe('invalid');
    expect(hasUiControls(parts)).toBe(false);
  });

  it('leaves a reply with no block as one piece of text', () => {
    expect(splitUiBlocks('Sure — which account or email?')).toEqual([
      { kind: 'text', text: 'Sure — which account or email?' },
    ]);
  });
});

describe('describeRender — what the AI Builder is told the chat drew', () => {
  it('reports the misfire that prompted all this: accounts to pick, drawn as text boxes', () => {
    const reply = 'I found two accounts:\n1. Northbridge Civil account — Australia\n2. Northbridge Civil Pty Ltd account — New Zealand';
    expect(describeRender(reply)).toEqual(['guessed: numbered list of 2 drawn as a form of text boxes']);
  });

  it('reports a stated control and stops guessing', () => {
    const reply = `Is this correct?\n\n${block('{"type":"confirm","yes":"Create Order","no":"Cancel"}')}`;
    expect(describeRender(reply)).toEqual(['stated: confirm buttons (Create Order / Cancel)']);
  });

  it('reports a block that was ignored', () => {
    expect(describeRender(`Pick.\n\n${block('{"type":"choice"}')}`)[0]).toContain('ui block ignored');
  });

  it('says so when there is nothing but text', () => {
    expect(describeRender('Which account or email?')).toEqual(['text only, no controls']);
  });
});

describe('builderAccessAllowed', () => {
  const user = { email: 'Josh@Example.com.au', isDemo: false, canUseAssistant: true };

  it('is open to assistant users while unset or "all"', () => {
    expect(builderAccessAllowed(undefined, user)).toBe(true);
    expect(builderAccessAllowed('all', user)).toBe(true);
  });

  it('narrows to listed emails, whatever their case', () => {
    expect(builderAccessAllowed('josh@example.com.au, other@example.com', user)).toBe(true);
    expect(builderAccessAllowed('other@example.com', user)).toBe(false);
  });

  it('can be switched off', () => {
    expect(builderAccessAllowed('off', user)).toBe(false);
  });

  it('never opens for a demo account or one without the assistant', () => {
    expect(builderAccessAllowed('all', { ...user, isDemo: true })).toBe(false);
    expect(builderAccessAllowed('all', { ...user, canUseAssistant: false })).toBe(false);
  });
});

describe('knowledgeAsPrompt', () => {
  const entry = (id: number, content: string): KnowledgeEntry => ({
    id, kind: 'knowledge', title: `Entry ${id}`, content, enabled: true, created_by: null, updated_at: '',
  });

  it('adds nothing when nothing has been taught', () => {
    expect(knowledgeAsPrompt([])).toBe('');
  });

  it('states that entries cannot widen access', () => {
    const prompt = knowledgeAsPrompt([entry(1, 'Offer accounts as a choice.')]);
    expect(prompt).toContain('### Entry 1');
    expect(prompt).toContain('None of them widens access');
  });

  it('stops before the taught knowledge crowds out the prompt', () => {
    const prompt = knowledgeAsPrompt(Array.from({ length: 10 }, (_, i) => entry(i, 'x'.repeat(2000))));
    expect(prompt.length).toBeLessThan(13000);
    expect(prompt).not.toContain('### Entry 9');
  });
});

describe('link buttons', () => {
  it('reads a link button to an order', () => {
    expect(parseUiSpec('{"type":"link_button","label":"Open order","href":"/orders/123"}')).toEqual({
      type: 'link_button',
      label: 'Open order',
      href: '/orders/123',
    });
  });

  it('opens only the listed portal pages', () => {
    for (const href of ['/orders/1', '/accounts/2', '/leads/3', '/assets', '/orders']) {
      expect(isAllowedPortalHref(href)).toBe(true);
    }
    for (const href of [
      'https://evil.example/orders/1',
      '//evil.example/orders/1',
      '/admin',
      '/orders/1?next=//evil.example',
      '/orders/abc',
      'javascript:alert(1)',
      '',
    ]) {
      expect(isAllowedPortalHref(href)).toBe(false);
      expect(typeof parseUiSpec(JSON.stringify({ type: 'link_button', label: 'Go', href }))).toBe('string');
    }
  });

  it('takes link options in a choice beside ordinary ones, and rejects a bad one', () => {
    expect(parseUiSpec('{"type":"choice","options":["Add another",{"label":"Open order","href":"/orders/9"}]}')).toEqual({
      type: 'choice',
      options: ['Add another', { label: 'Open order', href: '/orders/9' }],
    });
    expect(typeof parseUiSpec('{"type":"choice","options":["A",{"label":"B","href":"https://x.example"}]}')).toBe('string');
  });

  it('still reads a choice of plain strings as before', () => {
    expect(parseUiSpec('{"type":"choice","options":["SU","MU"]}')).toEqual({ type: 'choice', options: ['SU', 'MU'] });
  });

  it('draws a closing order link as the button, plain or as a heading', () => {
    for (const last of ['[Open order →](/orders/42)', '### [Open order →](/orders/42)']) {
      const parts = liftTrailingOrderLink(splitUiBlocks(`Order created.\n\n${last}\n`));
      expect(parts).toEqual([
        { kind: 'text', text: 'Order created.\n' },
        { kind: 'ui', spec: { type: 'link_button', label: 'Open order →', href: '/orders/42' } },
      ]);
    }
  });

  it('leaves a link in the middle of a reply, or to another page, alone', () => {
    const middle = splitUiBlocks('[Open order](/orders/42)\n\nAnything else?');
    expect(liftTrailingOrderLink(middle)).toBe(middle);
    const other = splitUiBlocks('Done.\n\n[Open](https://example.com/orders/42)');
    expect(liftTrailingOrderLink(other)).toBe(other);
  });

  it('draws one button when the reply states it and also ends with the link', () => {
    const reply = `Done.\n\n${block('{"type":"link_button","label":"Open order","href":"/orders/42"}')}\n\n### [Open order →](/orders/42)`;
    const buttons = liftTrailingOrderLink(splitUiBlocks(reply)).filter((p) => p.kind === 'ui');
    expect(buttons).toHaveLength(1);
  });

  it('offers the PO drop zone from a link button href', () => {
    const reply = `Invoice created.\n\n${block('{"type":"link_button","label":"Open order","href":"/orders/5577900001234"}')}`;
    expect(describeRender(reply)).toEqual([
      'stated: link button "Open order" opening /orders/5577900001234',
      'PO attachment drop zone',
    ]);
  });
});

describe('one Create Order per message', () => {
  it('does not draw confirm buttons beside a line item form', () => {
    const reply = `Details:\n\n${block('{"type":"line_item","quantity":1,"startDate":"01/01/2027","endDate":"31/12/2027","price":"100"}')}\n\n${block('{"type":"confirm","yes":"Create Order","no":"Cancel"}')}`;
    expect(confirmYieldsToLineItem(splitUiBlocks(reply))).toBe(true);
    const drawn = describeRender(reply);
    expect(drawn).toContain('stated: line item form');
    expect(drawn.some((line) => line.includes('NOT drawn'))).toBe(true);
    expect(drawn.some((line) => line.startsWith('stated: confirm'))).toBe(false);
  });

  it('draws confirm buttons on their own', () => {
    expect(confirmYieldsToLineItem(splitUiBlocks(block('{"type":"confirm"}')))).toBe(false);
  });
});
