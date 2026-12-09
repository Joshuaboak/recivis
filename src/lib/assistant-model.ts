/**
 * assistant-model.ts — one call to the Order Assistant's model, streamed.
 *
 * Lives outside the route so the parts that can go wrong quietly — putting a
 * streamed reply back together, deciding what to retry, judging whether a
 * reply is usable — can be tested without a provider.
 */

import { splitUiBlocks } from './chat-ui';

const OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions';

/** What the Order Assistant ran on before the model became a setting. Also what a failed fast reply is rerun on. */
export const DEFAULT_ASSISTANT_MODEL = '~anthropic/claude-opus-latest';

/**
 * The models for this request, read each time so a changed variable applies
 * without a code change.
 *
 * ORDER_ASSISTANT_MODEL — what turns run on. Unset means the default above.
 * ORDER_ASSISTANT_FALLBACK_MODEL — what a turn is rerun on when the first
 * model's reply is unusable. Unset means the default above.
 */
export function assistantModels(env: Record<string, string | undefined> = process.env): { primary: string; fallback: string } {
  return {
    primary: env.ORDER_ASSISTANT_MODEL?.trim() || DEFAULT_ASSISTANT_MODEL,
    fallback: env.ORDER_ASSISTANT_FALLBACK_MODEL?.trim() || DEFAULT_ASSISTANT_MODEL,
  };
}

export interface ModelToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export interface ModelMessage {
  role: 'assistant';
  content: string;
  tool_calls?: ModelToolCall[];
}

export interface ModelUsage {
  promptTokens?: number;
  completionTokens?: number;
  /** Prompt tokens read from the provider's cache. Above zero is a cache hit. */
  cachedTokens?: number;
  /** Prompt tokens written to the cache by this call. */
  cacheWriteTokens?: number;
}

export type ModelResult =
  | { ok: true; message: ModelMessage; usage: ModelUsage; finishReason: string | null }
  | { ok: false; status: number; body: string; retryAfterMs: number | null };

/** Puts a streamed reply back together, chunk by chunk. */
export class StreamAssembler {
  content = '';
  finishReason: string | null = null;
  usage: ModelUsage = {};
  error: { status: number; body: string } | null = null;
  private calls: ModelToolCall[] = [];

  /** Take one parsed stream chunk. Returns the reply text it added, if any. */
  push(chunk: Record<string, unknown>): string {
    const err = chunk.error as { code?: unknown; message?: unknown } | undefined;
    if (err) {
      const code = Number(err.code);
      this.error = {
        status: Number.isFinite(code) && code >= 400 ? code : 502,
        body: JSON.stringify(err),
      };
      return '';
    }

    const usage = chunk.usage as Record<string, unknown> | undefined;
    if (usage) {
      const details = usage.prompt_tokens_details as Record<string, unknown> | undefined;
      this.usage = {
        promptTokens: usage.prompt_tokens as number | undefined,
        completionTokens: usage.completion_tokens as number | undefined,
        cachedTokens: (details?.cached_tokens as number | undefined) ?? 0,
        cacheWriteTokens: (details?.cache_write_tokens as number | undefined) ?? 0,
      };
    }

    const choice = (chunk.choices as Array<Record<string, unknown>> | undefined)?.[0];
    if (!choice) return '';
    if (typeof choice.finish_reason === 'string') this.finishReason = choice.finish_reason;

    const delta = choice.delta as { content?: unknown; tool_calls?: Array<Record<string, unknown>> } | undefined;
    if (!delta) return '';

    for (const part of delta.tool_calls || []) {
      const index = typeof part.index === 'number' ? part.index : this.calls.length;
      const call = (this.calls[index] ||= { id: '', type: 'function', function: { name: '', arguments: '' } });
      const fn = part.function as { name?: string; arguments?: string } | undefined;
      if (typeof part.id === 'string' && part.id) call.id = part.id;
      if (fn?.name) call.function.name += fn.name;
      if (fn?.arguments) call.function.arguments += fn.arguments;
    }

    if (typeof delta.content === 'string' && delta.content) {
      this.content += delta.content;
      return delta.content;
    }
    return '';
  }

  message(): ModelMessage {
    const toolCalls = this.calls.filter(Boolean);
    return {
      role: 'assistant',
      content: this.content,
      ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
    };
  }
}

/** Retry-After as milliseconds: seconds, or an HTTP date. Null when absent or unreadable. */
export function retryAfterMs(header: string | null, now: number = Date.now()): number | null {
  if (!header) return null;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(header);
  return Number.isNaN(date) ? null : Math.max(0, date - now);
}

/** A rate limit or a provider fault is worth one more try. A 402 is a bill, and is not. */
export function isRetryable(status: number): boolean {
  return status === 429 || status >= 500;
}

interface CallOptions {
  apiKey: string;
  model: string;
  messages: unknown[];
  tools: unknown[];
  /** Called with each piece of reply text as it arrives. */
  onText?: (text: string) => void;
}

/** One streamed call. Never throws for a provider failure — that comes back as `ok: false`. */
export async function callModel(options: CallOptions): Promise<ModelResult> {
  let response: Response;
  try {
    response = await fetch(OPENROUTER_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${options.apiKey}`,
        'HTTP-Referer': process.env.NEXT_PUBLIC_APP_URL || 'https://recivis.up.railway.app',
        'X-Title': 'ReCivis',
      },
      body: JSON.stringify({
        model: options.model,
        messages: options.messages,
        tools: options.tools,
        max_tokens: 4096,
        stream: true,
        usage: { include: true },
      }),
    });
  } catch (error) {
    return { ok: false, status: 503, body: error instanceof Error ? error.message : 'network error', retryAfterMs: null };
  }

  if (!response.ok || !response.body) {
    return {
      ok: false,
      status: response.status || 502,
      body: await response.text().catch(() => ''),
      retryAfterMs: retryAfterMs(response.headers.get('retry-after')),
    };
  }

  const assembler = new StreamAssembler();
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';
      for (const line of lines) {
        // Comment lines (": OPENROUTER PROCESSING") keep the connection open and carry nothing.
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (!data || data === '[DONE]') continue;
        let chunk: Record<string, unknown>;
        try {
          chunk = JSON.parse(data);
        } catch {
          continue;
        }
        const text = assembler.push(chunk);
        if (text) options.onText?.(text);
      }
      if (assembler.error) break;
    }
  } catch (error) {
    return { ok: false, status: 502, body: error instanceof Error ? error.message : 'stream failed', retryAfterMs: null };
  }

  if (assembler.error) {
    reader.cancel().catch(() => {});
    return { ok: false, status: assembler.error.status, body: assembler.error.body, retryAfterMs: null };
  }
  return { ok: true, message: assembler.message(), usage: assembler.usage, finishReason: assembler.finishReason };
}

/**
 * Why a reply cannot be used as it stands, or null when it can.
 *
 * This is the test a faster model has to pass on every turn: tool arguments
 * that parse, and a final reply that is not empty and whose ui blocks are all
 * valid (which includes every link in them being an allowed portal path).
 */
export function replyProblem(message: ModelMessage): string | null {
  if (message.tool_calls?.length) {
    for (const call of message.tool_calls) {
      if (!call.function.name) return 'tool call with no name';
      // A tool with no arguments may send none at all.
      if (!call.function.arguments.trim()) continue;
      try {
        const args = JSON.parse(call.function.arguments);
        if (!args || typeof args !== 'object' || Array.isArray(args)) {
          return `malformed arguments for ${call.function.name}`;
        }
      } catch {
        return `malformed arguments for ${call.function.name}`;
      }
    }
    return null;
  }

  if (!message.content.trim()) return 'empty reply';

  const parts = splitUiBlocks(message.content);
  const invalid = parts.find(part => part.kind === 'invalid');
  if (invalid && invalid.kind === 'invalid') return `invalid ui block: ${invalid.reason}`;

  // A ui fence that was opened and never closed is drawn as raw JSON.
  const opened = (message.content.match(/```ui/g) || []).length;
  const closed = parts.filter(part => part.kind !== 'text').length;
  if (opened > closed) return 'invalid ui block: not closed';

  return null;
}

/** What a partner is told when the provider is down and nothing was written. */
export const UNAVAILABLE_MESSAGE =
  'The assistant is temporarily unavailable. Please try again in a few minutes. Your order has not been created.';
