/**
 * assistant-store.ts — the Order Assistant's taught knowledge, saved scripts
 * and action log, in PostgreSQL.
 *
 * Two rules hold for everything here:
 *
 *   1. Reads that feed the assistant never throw. If the database is down the
 *      assistant runs on its built-in prompt alone; it does not stop working
 *      because its notes are unreachable.
 *   2. Logging never throws and is never awaited by a request. An order must
 *      not fail, or wait, because a log row could not be written.
 */

import { query } from './db';
import type { AuthUser } from './api-auth';
import { builderAccessAllowed } from './builder-access';

export type KnowledgeKind = 'knowledge' | 'script';

export interface KnowledgeEntry {
  id: number;
  kind: KnowledgeKind;
  title: string;
  content: string;
  enabled: boolean;
  created_by: string | null;
  updated_at: string;
}

/** One entry is a correction, not a manual. */
export const MAX_ENTRY_CHARS = 2000;
/** Everything taught, together, must not crowd out the prompt it refines. */
const MAX_KNOWLEDGE_PROMPT_CHARS = 12000;

export function canUseBuilder(user: AuthUser): boolean {
  return builderAccessAllowed(process.env.AI_BUILDER_ACCESS, {
    email: user.email,
    isDemo: user.isDemo,
    canUseAssistant: user.permissions.canUseOrderAssistant || user.permissions.canViewReports,
  });
}

// --- Knowledge and scripts ---------------------------------------------------

export async function listEntries(kind: KnowledgeKind, enabledOnly = false): Promise<KnowledgeEntry[]> {
  try {
    const result = await query(
      `SELECT id, kind, title, content, enabled, created_by, updated_at
       FROM assistant_knowledge
       WHERE kind = $1 ${enabledOnly ? 'AND enabled = true' : ''}
       ORDER BY id`,
      [kind]
    );
    return result.rows as KnowledgeEntry[];
  } catch {
    return [];
  }
}

export async function addEntry(
  kind: KnowledgeKind,
  title: string,
  content: string,
  createdBy: string
): Promise<KnowledgeEntry> {
  const result = await query(
    `INSERT INTO assistant_knowledge (kind, title, content, created_by)
     VALUES ($1, $2, $3, $4)
     RETURNING id, kind, title, content, enabled, created_by, updated_at`,
    [kind, title.slice(0, 200), content.slice(0, MAX_ENTRY_CHARS), createdBy]
  );
  return result.rows[0] as KnowledgeEntry;
}

export async function updateEntry(
  id: number,
  changes: { title?: string; content?: string; enabled?: boolean }
): Promise<KnowledgeEntry | null> {
  const result = await query(
    `UPDATE assistant_knowledge
     SET title = COALESCE($2, title),
         content = COALESCE($3, content),
         enabled = COALESCE($4, enabled),
         updated_at = NOW()
     WHERE id = $1
     RETURNING id, kind, title, content, enabled, created_by, updated_at`,
    [
      id,
      changes.title?.slice(0, 200) ?? null,
      changes.content?.slice(0, MAX_ENTRY_CHARS) ?? null,
      changes.enabled ?? null,
    ]
  );
  return (result.rows[0] as KnowledgeEntry) || null;
}

export async function deleteEntry(id: number): Promise<boolean> {
  const result = await query('DELETE FROM assistant_knowledge WHERE id = $1', [id]);
  return (result.rowCount ?? 0) > 0;
}

/**
 * The taught knowledge as a system-prompt section, or '' when there is none.
 *
 * Framed so it can refine behaviour but not widen access: the prompt's access
 * rules are restated as outranking it, and the server enforces them regardless
 * of anything written here.
 */
export function knowledgeAsPrompt(entries: KnowledgeEntry[]): string {
  if (entries.length === 0) return '';

  let body = '';
  for (const entry of entries) {
    const section = `\n### ${entry.title}\n${entry.content}\n`;
    if (body.length + section.length > MAX_KNOWLEDGE_PROMPT_CHARS) break;
    body += section;
  }

  return `\n\n## Company Knowledge & Corrections
Maintained by CSA through the AI Builder. Each entry refines how you work, and
where one conflicts with earlier guidance on wording, flow or UI controls, the
entry wins. None of them widens access: the Role-Based Access Control rules
above, and the server's own checks, apply whatever is written here.
${body}`;
}

export async function getKnowledgePrompt(): Promise<string> {
  return knowledgeAsPrompt(await listEntries('knowledge', true));
}

// --- Action log --------------------------------------------------------------

export interface AssistantEvent {
  conversationId?: string | null;
  user: Pick<AuthUser, 'email' | 'resellerId'>;
  source: 'assistant' | 'builder';
  kind: string;
  name?: string;
  detail?: Record<string, unknown>;
  ok?: boolean;
  durationMs?: number;
}

/** Fire-and-forget. See rule 2 at the top of the file. */
export function logEvent(event: AssistantEvent): void {
  query(
    `INSERT INTO assistant_events
       (conversation_id, user_email, reseller_id, source, kind, name, detail, ok, duration_ms)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [
      event.conversationId?.slice(0, 64) ?? null,
      event.user.email,
      event.user.resellerId,
      event.source,
      event.kind,
      event.name ?? null,
      event.detail ? JSON.stringify(event.detail) : null,
      event.ok ?? null,
      event.durationMs ?? null,
    ]
  ).catch(() => {});
}

/**
 * The id of the last reply the assistant gave in a conversation, or null when
 * there is none on record (a new conversation, or the database is down).
 *
 * This is what makes a control answerable only once: the chat sends the id of
 * the message a clicked control sits on, and a click from any message but this
 * one is refused. Null means "cannot tell", and the caller lets it through —
 * rule 1 at the top of the file: the assistant does not stop working because
 * its log is unreachable.
 */
export async function latestReplyId(conversationId: string): Promise<string | null> {
  try {
    const result = await query(
      `SELECT detail->>'replyId' AS reply_id
       FROM assistant_events
       WHERE conversation_id = $1 AND source = 'assistant' AND detail->>'replyId' IS NOT NULL
       ORDER BY id DESC
       LIMIT 1`,
      [conversationId.slice(0, 64)]
    );
    return (result.rows[0]?.reply_id as string | undefined) ?? null;
  } catch {
    return null;
  }
}

/**
 * The latest time the AI provider refused a request for billing (402) or rate
 * limits (429), if that was in the last day and no reply has succeeded since.
 * Null otherwise, and null when the database cannot say.
 */
export async function latestProviderAlert(): Promise<{ at: string; status: string; body: string } | null> {
  try {
    const result = await query(
      `SELECT created_at, name, detail->>'body' AS body
       FROM assistant_events
       WHERE kind = 'provider_alert'
         AND created_at > NOW() - INTERVAL '24 hours'
         AND id > COALESCE(
           (SELECT MAX(id) FROM assistant_events WHERE source = 'assistant' AND kind = 'assistant_message' AND ok = true),
           0
         )
       ORDER BY id DESC
       LIMIT 1`
    );
    const row = result.rows[0];
    if (!row) return null;
    return { at: new Date(row.created_at).toISOString(), status: String(row.name || ''), body: String(row.body || '') };
  } catch {
    return null;
  }
}

export async function recentEvents(options: {
  limit?: number;
  kind?: string;
  conversationId?: string;
  failedOnly?: boolean;
}): Promise<unknown[]> {
  const where: string[] = [];
  const params: unknown[] = [];
  if (options.kind) { params.push(options.kind); where.push(`kind = $${params.length}`); }
  if (options.conversationId) { params.push(options.conversationId); where.push(`conversation_id = $${params.length}`); }
  if (options.failedOnly) where.push('ok = false');
  params.push(Math.min(Math.max(options.limit ?? 40, 1), 100));

  const result = await query(
    `SELECT created_at, conversation_id, user_email, source, kind, name, detail, ok, duration_ms
     FROM assistant_events
     ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
     ORDER BY id DESC
     LIMIT $${params.length}`,
    params
  );
  return result.rows;
}

/** What the assistant has been asked to do, and how it went, over a period. */
export async function eventStats(days: number): Promise<Record<string, unknown>> {
  const since = [Math.min(Math.max(days, 1), 365)];
  const window = `created_at >= NOW() - make_interval(days => $1::int) AND source = 'assistant'`;

  const [totals, tools, asks, clicks] = await Promise.all([
    query(
      `SELECT COUNT(DISTINCT conversation_id) AS conversations,
              COUNT(*) FILTER (WHERE kind = 'user_message') AS user_messages,
              COUNT(*) FILTER (WHERE kind = 'tool_call') AS tool_calls,
              COUNT(*) FILTER (WHERE kind = 'tool_call' AND ok = false) AS failed_tool_calls,
              COUNT(*) FILTER (WHERE kind = 'error') AS errors
       FROM assistant_events WHERE ${window}`,
      since
    ),
    query(
      `SELECT name, detail->>'module' AS module, COUNT(*) AS calls,
              COUNT(*) FILTER (WHERE ok = false) AS failed,
              ROUND(AVG(duration_ms)) AS avg_ms
       FROM assistant_events
       WHERE ${window} AND kind = 'tool_call'
       GROUP BY name, detail->>'module'
       ORDER BY calls DESC
       LIMIT 30`,
      since
    ),
    query(
      `SELECT LOWER(LEFT(detail->>'text', 80)) AS message, COUNT(*) AS times
       FROM assistant_events
       WHERE ${window} AND kind = 'user_message' AND detail->>'via' = 'typed'
       GROUP BY 1
       ORDER BY times DESC
       LIMIT 25`,
      since
    ),
    query(
      `SELECT detail->>'via' AS via, COUNT(*) AS times
       FROM assistant_events
       WHERE ${window} AND kind = 'user_message'
       GROUP BY 1
       ORDER BY times DESC`,
      since
    ),
  ]);

  return {
    days: since[0],
    totals: totals.rows[0],
    tools: tools.rows,
    most_typed_messages: asks.rows,
    input_method: clicks.rows,
  };
}
