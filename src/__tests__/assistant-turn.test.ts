/**
 * Tests for the parts of an Order Assistant turn that fail quietly: what day
 * it is for the user, putting a streamed reply back together, what is retried,
 * and whether a reply is usable.
 */
import { describe, it, expect } from 'vitest';
import { nowInZone, resolveTimeZone, currentDateSection } from '@/lib/assistant-time';
import {
  DEFAULT_ASSISTANT_MODEL, StreamAssembler, assistantModels, isRetryable, replyProblem, retryAfterMs,
} from '@/lib/assistant-model';
import { getSystemPrompt } from '@/lib/ai-tools';
import { streamingText } from '@/lib/chat-ui';

describe('the user\'s own day', () => {
  // PO#1443: 22:18 UTC on the 9th was already the 10th for everybody involved.
  const at = new Date('2026-12-09T22:18:00Z');

  it('is the 10th in Bucharest and in Melbourne, not the UTC 9th', () => {
    expect(nowInZone('Europe/Bucharest', at)).toMatchObject({ todayAU: '10/12/2026', todayISO: '2026-12-10', time: '00:18' });
    expect(nowInZone('Australia/Melbourne', at)).toMatchObject({ todayAU: '10/12/2026', todayISO: '2026-12-10', time: '09:18' });
  });

  it('counts thirty days on the calendar, across a year end', () => {
    expect(nowInZone('Europe/Bucharest', at)).toMatchObject({ plus30AU: '09/01/2027', plus30ISO: '2027-01-09' });
  });

  it('writes the date line with the time and the zone', () => {
    expect(currentDateSection(nowInZone('Europe/Bucharest', at)))
      .toContain("Today's date: 10/12/2026 (2026-12-10), 00:18 Europe/Bucharest");
  });

  it('fills every date literal in the prompt from the same day', () => {
    const prompt = getSystemPrompt(nowInZone('Australia/Melbourne', at));
    expect(prompt).toContain("Today's date: 10/12/2026 (2026-12-10)");
    expect(prompt).toContain('(Renewal_Date:greater_equal:2026-12-10)and(Renewal_Date:less_equal:2027-01-09)');
    expect(prompt).toContain('(Invoice_Date:greater_equal:2026-12-10)');
    expect(prompt).not.toMatch(/\{(TODAY|PLUS30)_/);
    expect(prompt).not.toContain('2026-12-09');
  });

  it('takes the browser zone, then the region, then Melbourne — never UTC', () => {
    expect(resolveTimeZone('Europe/Bucharest', 'ANZ')).toBe('Europe/Bucharest');
    expect(resolveTimeZone(undefined, 'EU')).toBe('Europe/Bucharest');
    expect(resolveTimeZone('Not/AZone', 'ANZ')).toBe('Australia/Melbourne');
    expect(resolveTimeZone('UTC', 'EU')).toBe('Europe/Bucharest');
    expect(resolveTimeZone('Etc/UTC', null)).toBe('Australia/Melbourne');
    expect(resolveTimeZone(null, 'somewhere')).toBe('Australia/Melbourne');
  });
});

describe('StreamAssembler', () => {
  it('joins reply text and reports each piece', () => {
    const a = new StreamAssembler();
    expect(a.push({ choices: [{ delta: { content: 'Order ' } }] })).toBe('Order ');
    expect(a.push({ choices: [{ delta: { content: 'created.' }, finish_reason: 'stop' }] })).toBe('created.');
    a.push({ choices: [], usage: { prompt_tokens: 9000, completion_tokens: 12, prompt_tokens_details: { cached_tokens: 8500 } } });
    expect(a.message()).toEqual({ role: 'assistant', content: 'Order created.' });
    expect(a.finishReason).toBe('stop');
    expect(a.usage.cachedTokens).toBe(8500);
  });

  it('puts parallel tool calls back together from their fragments', () => {
    const a = new StreamAssembler();
    a.push({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'lookup_customer', arguments: '{"em' } }] } }] });
    a.push({ choices: [{ delta: { tool_calls: [{ index: 1, id: 'c2', function: { name: 'get_variables', arguments: '' } }] } }] });
    a.push({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'ail":"a@b.ro"}' } }] } }] });
    expect(a.message().tool_calls).toEqual([
      { id: 'c1', type: 'function', function: { name: 'lookup_customer', arguments: '{"email":"a@b.ro"}' } },
      { id: 'c2', type: 'function', function: { name: 'get_variables', arguments: '' } },
    ]);
  });

  it('keeps an error sent inside the stream, with its status', () => {
    const a = new StreamAssembler();
    a.push({ error: { code: 402, message: 'Insufficient credits' } });
    expect(a.error).toEqual({ status: 402, body: '{"code":402,"message":"Insufficient credits"}' });
  });
});

describe('retry rules', () => {
  it('retries a rate limit or a provider fault, not a bill', () => {
    expect(isRetryable(429)).toBe(true);
    expect(isRetryable(500)).toBe(true);
    expect(isRetryable(503)).toBe(true);
    expect(isRetryable(402)).toBe(false);
    expect(isRetryable(400)).toBe(false);
  });

  it('reads Retry-After as seconds or as a date', () => {
    expect(retryAfterMs('3')).toBe(3000);
    expect(retryAfterMs('Wed, 09 Dec 2026 22:18:05 GMT', Date.parse('2026-12-09T22:18:00Z'))).toBe(5000);
    expect(retryAfterMs(null)).toBeNull();
    expect(retryAfterMs('soon')).toBeNull();
  });
});

describe('replyProblem', () => {
  const reply = (content: string) => ({ role: 'assistant' as const, content });
  const call = (name: string, args: string) => ({
    role: 'assistant' as const,
    content: '',
    tool_calls: [{ id: 'c1', type: 'function' as const, function: { name, arguments: args } }],
  });

  it('passes a normal reply and a normal tool call', () => {
    expect(replyProblem(reply('Done.\n\n```ui\n{"type":"link_button","label":"Open order","href":"/orders/123"}\n```'))).toBeNull();
    expect(replyProblem(call('lookup_customer', '{"email":"a@b.ro"}'))).toBeNull();
    expect(replyProblem(call('get_variables', ''))).toBeNull();
  });

  it('catches an empty reply, bad ui JSON, a link outside the portal and an unclosed block', () => {
    expect(replyProblem(reply('  '))).toBe('empty reply');
    expect(replyProblem(reply('Pick one\n```ui\n{"type":"choice","options":[\n```'))).toMatch(/invalid ui block/);
    expect(replyProblem(reply('```ui\n{"type":"link_button","label":"Open","href":"https://crm.zoho.com.au/x"}\n```'))).toMatch(/not a portal page/);
    expect(replyProblem(reply('Here you go\n```ui\n{"type":"confirm","yes":"Create Order"'))).toBe('invalid ui block: not closed');
  });

  it('catches tool arguments that do not parse', () => {
    expect(replyProblem(call('create_records', '{"module":"Invoices","records":['))).toBe('malformed arguments for create_records');
    expect(replyProblem(call('create_records', '"Invoices"'))).toBe('malformed arguments for create_records');
  });
});

describe('assistantModels', () => {
  it('defaults both to the model in use before it was a setting', () => {
    expect(assistantModels({})).toEqual({ primary: DEFAULT_ASSISTANT_MODEL, fallback: DEFAULT_ASSISTANT_MODEL });
  });

  it('takes the fast model from the setting and keeps the default as fallback', () => {
    expect(assistantModels({ ORDER_ASSISTANT_MODEL: ' ~anthropic/claude-haiku-latest ' }))
      .toEqual({ primary: '~anthropic/claude-haiku-latest', fallback: DEFAULT_ASSISTANT_MODEL });
  });
});

describe('streamingText', () => {
  it('holds back an unfinished ui block and a fence that may be starting', () => {
    expect(streamingText('Order created.\n\n```ui\n{"type":"link_bu')).toBe('Order created.');
    expect(streamingText('Order created.\n\n``')).toBe('Order created.');
    expect(streamingText('Order created.\n\n```u')).toBe('Order created.');
  });

  it('keeps a finished block, and plain text as it is', () => {
    const done = 'Pick\n```ui\n{"type":"confirm","yes":"Go","no":"Stop"}\n```';
    expect(streamingText(done)).toBe(done);
    expect(streamingText('Looking that up')).toBe('Looking that up');
  });

  it('never shows a lookup block', () => {
    expect(streamingText('Done.\n<crm-lookups>\nsearch_records')).toBe('Done.');
  });
});
