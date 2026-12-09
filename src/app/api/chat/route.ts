import { NextRequest, NextResponse } from 'next/server';
import { executeZohoTool, resetSession } from '@/lib/zoho';
import { toolDefinitions, getSystemPrompt } from '@/lib/ai-tools';
import { log } from '@/lib/logger';
import { requireAuth, isAdmin } from '@/lib/api-auth';
import type { AuthUser } from '@/lib/api-auth';
import { MODULE_SCOPES, WRITABLE_MODULES, recordInScope, scopingAccountId } from '@/lib/tenant-scope';
import { isGenericDomain } from '@/lib/email-domain';
import {
  NOT_YOURS,
  accountIsVisible,
  fetchRecord,
  recordIsVisible,
  visibleAccountIds,
} from '@/lib/record-access';
import { getKnowledgePrompt, latestReplyId, logEvent } from '@/lib/assistant-store';
import {
  MEMO_TOOLS,
  buildLookupMemo,
  cachedProductRead,
  invoiceSnapshot,
  lookupCustomer,
  resellerContext,
  stripLookupMemo,
  writtenRecords,
  writtenSummary,
  type MemoEntry,
  type WrittenRecord,
} from '@/lib/assistant-lookups';
import { UNAVAILABLE_MESSAGE, assistantModels, callModel, isRetryable, replyProblem } from '@/lib/assistant-model';
import { currentDateSection, nowInZone, resolveTimeZone } from '@/lib/assistant-time';

/** How long to wait before the one retry when the provider names no time. */
const DEFAULT_RETRY_WAIT_MS = 2000;
/** A provider asking for longer than this is not waited for; the user is told to try again later. */
const MAX_RETRY_WAIT_MS = 20000;

interface ToolCall {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string;
  };
}

/**
 * The tenant boundary itself lives in lib/tenant-scope.ts so it can be tested,
 * and the fetching-and-answering half in lib/record-access.ts so every route
 * enforces the identical rules. What stays here is only how those rules apply
 * to this route's tools.
 */

const READ_TOOLS = new Set(['search_records', 'get_record']);
const WRITE_TOOLS = new Set(['create_records', 'update_records']);

/** Prices within a cent are the same price; floats and currency rounding differ. */
const PRICE_TOLERANCE = 0.01;

/**
 * The first line item priced away from its product's catalogue price, by
 * product name, or null when every line matches.
 *
 * A line whose price cannot be checked — no product, or a product that will not
 * load — counts as repriced. The alternative is letting an unverifiable price
 * through the one check standing between a partner and a discount they may not
 * give.
 */
async function firstRepricedLine(
  lineItems: Array<Record<string, unknown>> | undefined
): Promise<string | null> {
  for (const line of lineItems || []) {
    const productId = (line.Product_Name as { id?: string } | null)?.id;
    if (!productId) return 'A line with no product on it';

    const product = await fetchRecord('Products', productId);
    const catalogue = Number(product?.Unit_Price);
    if (!product || !Number.isFinite(catalogue)) {
      return (line.Product_Name as { name?: string } | null)?.name || 'A line';
    }

    // Quantity multiplies the line, not the unit price Zoho holds.
    const asked = Number(line.List_Price);
    if (!Number.isFinite(asked)) continue; // no price named — the catalogue one stands
    if (Math.abs(asked - catalogue) > PRICE_TOLERANCE) {
      return (product.Product_Name as string) || 'That line';
    }
  }
  return null;
}

/**
 * Server-side RBAC on AI tool calls, before execution.
 *
 * Returns an error string to block the call, or null to allow it. Also edits
 * `args` in place so scoped searches always fetch the Reseller field the
 * post-filter needs.
 */
async function enforceToolRBAC(
  user: AuthUser,
  toolName: string,
  args: Record<string, unknown>
): Promise<string | null> {
  const moduleName = String(args.module || '');
  const records = args.records as Array<Record<string, unknown>> | undefined;

  // Scoped to no resellers means there is nothing this user may read.
  if (user.allowedResellerIds.length === 0) {
    return 'Your account is not linked to a partner, so customer records are not available.';
  }

  if ((READ_TOOLS.has(toolName) || WRITE_TOOLS.has(toolName)) && !MODULE_SCOPES[moduleName]) {
    return `The ${moduleName || 'requested'} module is not available through the assistant.`;
  }

  // The post-filter reads record.Reseller, so it has to come back in the results.
  if (READ_TOOLS.has(toolName) && MODULE_SCOPES[moduleName]?.kind === 'reseller-lookup') {
    const fields = String(args.fields || '');
    if (fields && !fields.includes('Reseller')) {
      args.fields = fields + ',Reseller';
    }
  }

  // Related records are scoped by proving the caller may see the parent.
  if (toolName === 'get_related_records') {
    const parentModule = String(args.parent_module || '');
    const parentId = String(args.parent_id || '');
    if (!parentModule || !parentId) {
      return 'A parent module and record id are required to fetch related records.';
    }
    if (!(await recordIsVisible(user, parentModule, parentId))) {
      return NOT_YOURS;
    }
    return null;
  }

  if (WRITE_TOOLS.has(toolName)) {
    if (!WRITABLE_MODULES.has(moduleName)) {
      // Partner records are administered by CSA and assets are issued by the
      // licensing system, so neither is authored from here.
      return `The assistant can create and update accounts, contacts, leads and orders, but not ${moduleName} records.`;
    }

    for (const rec of records || []) {
      // A free-mail domain on an account never identifies the company, and
      // would claim every later gmail enquiry for it. Dropped rather than
      // refused: the assistant fills this field on its own from whatever
      // address it was given, so an error here would stall an order the
      // partner never asked to have a domain on. The system prompt covers the
      // one case the user asks for a generic domain outright.
      if (moduleName === 'Accounts' && isGenericDomain(rec.Email_Domain as string | undefined)) {
        delete rec.Email_Domain;
      }

      // Changing an existing record means proving it is the caller's first —
      // otherwise any id would do.
      if (toolName === 'update_records') {
        const recordId = typeof rec.id === 'string' ? rec.id : '';
        if (!recordId) return 'An id is required to update a record.';
        if (!(await recordIsVisible(user, moduleName, recordId))) {
          return NOT_YOURS;
        }
      }

      // A record cannot be filed under a partner the caller may not see.
      const resellerId = (rec.Reseller as { id?: string })?.id || rec.Reseller;
      if (typeof resellerId === 'string' && !user.allowedResellerIds.includes(resellerId)) {
        return 'You cannot file records under another partner.';
      }

      // Contacts inherit their partner from their account, so the account has
      // to be one the caller may see.
      if (moduleName === 'Contacts') {
        const accountId = (rec.Account_Name as { id?: string })?.id;
        if (accountId && !(await accountIsVisible(user, accountId))) {
          return NOT_YOURS;
        }
      }

      if (moduleName === 'Invoices') {
        // Same gate as POST /api/invoices — the assistant is not a way round it.
        if (toolName === 'create_records' && !user.permissions.canCreateInvoices) {
          return 'You do not have permission to create orders.';
        }
        if (rec.Status === 'Approved' && !user.permissions.canApproveInvoices) {
          return 'You do not have permission to approve invoices.';
        }
        if (rec.Send_Invoice === true && !user.permissions.canSendInvoices) {
          return 'You do not have permission to send invoices.';
        }
        // What this permission protects is a price somebody *chose* — a
        // discount, a negotiated figure. It used to be inferred from
        // Contract_Term_Years being 0, which marks "not a standard annual
        // term" and catches a co-term along with an override: a co-termed
        // licence runs to the customer's existing renewal date, so its term is
        // short by definition. That refused partners a co-term they were
        // entitled to raise, and told them to find somebody with pricing
        // authority for a figure the CRM works out itself.
        //
        // So compare the price instead of guessing from the term. A line at
        // the catalogue price is not an override however odd its dates are,
        // and the CRM pro-rates a short period from those dates on creation.
        if (!user.permissions.canModifyPrices) {
          const lineItems = rec.Invoiced_Items as Array<Record<string, unknown>> | undefined;
          const overridden = await firstRepricedLine(lineItems);
          if (overridden) {
            return `You do not have permission to change line item prices. ${overridden} is priced away from the catalogue.`;
          }
        }
      }
    }
  }

  // Renewal generation creates real invoices from asset ids, so every asset
  // must be shown to belong to the caller before the function runs.
  if (toolName === 'call_renewal_function') {
    // Same gate as POST /api/renewals.
    if (!user.permissions.canCreateRenewals) {
      return 'You do not have permission to create renewals.';
    }
    const assetIds = (args.asset_ids as string[] | undefined) || [];
    if (assetIds.length === 0) return 'No assets were given to renew.';
    if (assetIds.length > 20) return 'Too many assets in one renewal. Please do 20 or fewer at a time.';
    for (const assetId of assetIds) {
      if (!(await recordIsVisible(user, 'Assets1', assetId))) {
        return 'One or more of those licences belongs to another partner.';
      }
    }
  }

  return null;
}

/**
 * Post-execution RBAC filter: removes Account records the user doesn't have access to.
 * This is the critical enforcement for the AI chat — it prevents the AI from ever
 * seeing accounts belonging to other resellers, blocking the entire invoice flow.
 */
async function filterResultsForRBAC(
  user: AuthUser,
  toolName: string,
  args: Record<string, unknown>,
  result: unknown
): Promise<unknown> {
  const moduleName = String(args.module || '');
  const scope = MODULE_SCOPES[moduleName];

  if (!READ_TOOLS.has(toolName)) return result;
  // An unknown module never reaches here — enforceToolRBAC blocks it — and a
  // catalogue module holds no partner data to separate.
  if (!scope || scope.kind === 'catalogue') return result;

  try {
    const res = result as { content?: Array<{ text?: string }> };
    if (!res?.content) return result;

    for (const item of res.content) {
      if (!item.text) continue;
      try {
        const parsed = JSON.parse(item.text);
        if (!parsed.data || !Array.isArray(parsed.data)) continue;

        // Records scoped through an account need those accounts resolved
        // before anything can be judged. Done once for the whole page.
        let allowedAccounts: Set<string> | undefined;
        if (scope.kind === 'via-account') {
          const accountIds = (parsed.data as Record<string, unknown>[])
            .map(record => scopingAccountId(scope, record))
            .filter((id): id is string => !!id);
          allowedAccounts = await visibleAccountIds(user, accountIds);
        }

        const originalCount = parsed.data.length;
        parsed.data = parsed.data.filter((record: Record<string, unknown>) =>
          recordInScope(user, scope, record, allowedAccounts)
        );

        if (parsed.data.length === 0 && originalCount > 0) {
          // All results were filtered — tell the AI why
          // Phrased as an instruction because the model reads this, not the
          // user: left as a bare statement it tends to paraphrase the denial
          // into something that sounds like a system fault.
          parsed.message = `Every ${moduleName} record matching this search is assigned to another partner, and this user has access to none of them. Tell the user exactly: "${NOT_YOURS}" Do not describe the search or the filtering.`;
        }

        item.text = JSON.stringify(parsed);
      } catch { /* skip unparseable content items */ }
    }

    return result;
  } catch {
    return result;
  }
}

const TOOL_STATUS: Record<string, string> = {
  lookup_customer: 'Looking up the customer...',
  search_records: 'Searching CRM records...',
  get_record: 'Fetching record details...',
  get_related_records: 'Loading related records...',
  create_records: 'Creating records in CRM...',
  update_records: 'Updating CRM records...',
  get_variables: 'Checking system settings...',
  call_renewal_function: 'Generating renewal invoice...',
};

function convertTools() {
  return toolDefinitions.map((tool) => ({
    type: 'function' as const,
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.input_schema,
    },
  }));
}

export async function POST(request: NextRequest) {
  const authResult = await requireAuth(request);
  if (authResult instanceof NextResponse) return authResult;
  const authUser = authResult;

  // The Order Assistant and the Reports AI Assistant both run on this route,
  // so either permission opens it. Admins hold both.
  if (!authUser.permissions.canUseOrderAssistant && !authUser.permissions.canViewReports) {
    return NextResponse.json({ error: 'You do not have permission to use the AI assistant' }, { status: 403 });
  }

  const encoder = new TextEncoder();
  const requestStart = Date.now();

  const stream = new ReadableStream({
    async start(controller) {
      function sendEvent(type: string, data: unknown) {
        controller.enqueue(
          encoder.encode(`data: ${JSON.stringify({ type, ...data as Record<string, unknown> })}\n\n`)
        );
      }

      /** Records this turn created or changed. Once there is one, the turn is never run again. */
      const written: WrittenRecord[] = [];

      try {
        const {
          messages,
          conversationId: rawConversationId,
          via,
          replyId: rawReplyId,
          controlMessageId: rawControlMessageId,
          timeZone,
        } = await request.json();
        const conversationId = typeof rawConversationId === 'string' ? rawConversationId : null;
        /** The id the chat will give this reply. Logged, so the next click can be checked against it. */
        const replyId = typeof rawReplyId === 'string' ? rawReplyId.slice(0, 64) : undefined;
        const controlMessageId = typeof rawControlMessageId === 'string' ? rawControlMessageId.slice(0, 64) : null;
        /** One row in the action log for this conversation. */
        const record = (
          kind: string,
          extra: { name?: string; detail?: Record<string, unknown>; ok?: boolean; durationMs?: number } = {}
        ) => logEvent({ conversationId, user: authUser, source: 'assistant', kind, ...extra });

        // A button or form answers the reply it sits on, and only while that is
        // the latest one. A click from an earlier message — an old "Create
        // Order" under a summary that has since changed, a second tab, a
        // replayed request — is refused before the model sees it.
        if (controlMessageId && conversationId) {
          const latest = await latestReplyId(conversationId);
          if (latest && latest !== controlMessageId) {
            log('warn', 'api', 'Stale control submission refused', { controlMessageId, latest });
            record('error', { name: 'stale_control', detail: { controlMessageId, latest }, ok: false });
            sendEvent('error', {
              error: 'That button or form belongs to an earlier message, so nothing was done. Use the controls on the latest reply, or type your answer.',
            });
            controller.close();
            return;
          }
        }

        const lastUserMsg = messages.filter((m: { role: string }) => m.role === 'user').pop();
        const userInput = typeof lastUserMsg?.content === 'string'
          ? lastUserMsg.content.slice(0, 100)
          : '[multimodal]';

        // The user's own day, worked out fresh for this message.
        const now = nowInZone(resolveTimeZone(timeZone, authUser.resellerRegion));

        log('info', 'api', `Chat request from ${authUser.name}`, {
          userInput,
          messageCount: messages.length,
          role: authUser.role,
          today: now.todayISO,
          zone: now.zone,
        });
        record('user_message', {
          detail: {
            text: typeof lastUserMsg?.content === 'string' ? lastUserMsg.content.slice(0, 500) : '[multimodal]',
            via: typeof via === 'string' ? via.slice(0, 20) : 'typed',
            messageCount: messages.length,
          },
        });

        const apiKey = process.env.OPENROUTER_API_KEY;
        if (!apiKey) {
          log('error', 'api', 'OpenRouter API key not configured');
          sendEvent('error', { error: 'OpenRouter API key not configured' });
          controller.close();
          return;
        }

        // Build user context from SERVER-SIDE auth (never trust client-provided user data)
        const userContext = `\n\n## Current User\n- Email: ${authUser.email}\n- Name: ${authUser.name}\n- Role: ${authUser.role}\n- Reseller ID: ${authUser.resellerId || 'N/A'}\n- Allowed Reseller IDs: ${authUser.allowedResellerIds.length > 0 ? authUser.allowedResellerIds.join(', ') : 'ALL (admin)'}\n- Can Create Invoices: ${authUser.permissions.canCreateInvoices}\n- Can Approve Invoices: ${authUser.permissions.canApproveInvoices}\n- Can Send Invoices: ${authUser.permissions.canSendInvoices}\n- Can Modify Prices: ${authUser.permissions.canModifyPrices}\n- Can Create Renewals: ${authUser.permissions.canCreateRenewals}
- CRM Access: ${authUser.permissions.canAccessCrm}`;

        // The user's own partner record(s), so the model never spends a call
        // fetching them. A failure here costs only that saving.
        const [knowledgePrompt, partnerRecords] = await Promise.all([
          getKnowledgePrompt(),
          resellerContext(authUser).catch(() => ''),
        ]);

        // Two parts, in this order, so the provider can cache the first. The
        // built-in prompt and the taught corrections are the same for every
        // message (the dates in them change once a day); the date line, the
        // user and their partner records differ per message and come after
        // the cache breakpoint.
        const systemMessage = {
          role: 'system',
          content: [
            {
              type: 'text',
              text: getSystemPrompt(now) + knowledgePrompt,
              cache_control: { type: 'ephemeral' },
            },
            { type: 'text', text: currentDateSection(now) + userContext + partnerRecords },
          ],
        };

        // A second breakpoint on the message being answered: every further
        // model call in this turn (one per round of tool calls) re-reads the
        // whole conversation up to here from the cache.
        const history = [...messages];
        const last = history[history.length - 1];
        if (last?.role === 'user' && typeof last.content === 'string' && last.content) {
          history[history.length - 1] = {
            role: 'user',
            content: [{ type: 'text', text: last.content, cache_control: { type: 'ephemeral' } }],
          };
        }

        const conversationMessages: unknown[] = [systemMessage, ...history];
        const tools = convertTools();
        const { primary, fallback } = assistantModels();
        let model = primary;
        /** A turn is rerun on the fallback model once at most. */
        let fellBack = false;
        let iteration = 0;
        let maxIterations = 15;
        /**
         * What this turn read from and wrote to the CRM, after the RBAC
         * filter. Sent back with the reply so the next turn still has the
         * record ids — the conversation holds reply text only, not tool
         * results.
         */
        const lookups: MemoEntry[] = [];

        /** End the turn with a reply. */
        const finish = (content: string, ok = true) => {
          record('assistant_message', {
            detail: { text: content.slice(0, 2000), iterations: iteration, replyId, model, fellBack },
            ok,
            durationMs: Date.now() - requestStart,
          });
          sendEvent('done', { content: stripLookupMemo(content), memo: buildLookupMemo(lookups) });
          controller.close();
        };

        while (maxIterations > 0) {
          maxIterations--;
          iteration++;

          sendEvent('status', { message: 'Thinking...' });

          const aiStart = Date.now();
          /** Whether any reply text has reached the chat from this call. */
          let streamed = false;
          const callOnce = () => {
            streamed = false;
            return callModel({
              apiKey,
              model,
              messages: conversationMessages,
              tools,
              onText: (text) => {
                streamed = true;
                sendEvent('delta', { text });
              },
            });
          };

          let result = await callOnce();

          // One automatic retry for a rate limit or a provider fault, after
          // however long the provider asked for. A 402 is not retried: asking
          // again does not pay the bill.
          if (!result.ok && isRetryable(result.status) && (result.retryAfterMs ?? 0) <= MAX_RETRY_WAIT_MS) {
            const wait = result.retryAfterMs ?? DEFAULT_RETRY_WAIT_MS;
            log('warn', 'ai', `Provider error ${result.status}, retrying once in ${wait}ms`, { error: result.body, model });
            record('error', { name: 'provider_retry', detail: { status: result.status, body: result.body.slice(0, 8000), model, wait }, ok: false });
            if (streamed) sendEvent('reset', {});
            await new Promise((resolve) => setTimeout(resolve, wait));
            result = await callOnce();
          }
          const aiDuration = Date.now() - aiStart;

          if (!result.ok) {
            // The whole body, not a slice: it says whether this is credit,
            // a spending limit, a key limit or the upstream model.
            log('error', 'ai', `Provider error ${result.status}`, { error: result.body, model, iteration }, aiDuration);
            record('error', {
              name: 'provider',
              detail: { status: result.status, body: result.body.slice(0, 8000), model, iteration, wroteFirst: written.length > 0 },
              ok: false,
              durationMs: aiDuration,
            });
            // Shown to CSA admins in the chat until a later turn succeeds.
            if (result.status === 402 || result.status === 429) {
              record('provider_alert', { name: String(result.status), detail: { body: result.body.slice(0, 2000), model }, ok: false });
            }

            if (streamed) sendEvent('reset', {});
            if (written.length > 0) {
              // Something was saved before the provider failed. Say what, and
              // link it — "not created" would be untrue and invite a second one.
              finish(writtenSummary(written), false);
            } else {
              sendEvent('error', { error: UNAVAILABLE_MESSAGE, retry: true });
              controller.close();
            }
            return;
          }

          const assistantMessage = result.message;
          const hasToolCalls = !!assistantMessage.tool_calls?.length;

          log('info', 'ai', `AI response (iteration ${iteration})`, {
            model,
            hasToolCalls,
            toolCallCount: assistantMessage.tool_calls?.length || 0,
            contentLength: assistantMessage.content.length,
            promptTokens: result.usage.promptTokens,
            completionTokens: result.usage.completionTokens,
            cachedTokens: result.usage.cachedTokens,
            cacheWriteTokens: result.usage.cacheWriteTokens,
            finishReason: result.finishReason,
          }, aiDuration);
          record('model_call', {
            name: model,
            detail: { iteration, ...result.usage, finishReason: result.finishReason },
            ok: true,
            durationMs: aiDuration,
          });

          // A reply the chat cannot use — an invalid ui block, nothing at all,
          // tool arguments that do not parse — is rerun once on the fallback
          // model. Only when the two models differ, and never after this turn
          // has written a record: running it again could write it twice.
          const problem = model !== fallback && !fellBack ? replyProblem(assistantMessage) : null;
          if (problem) {
            if (written.length === 0) {
              fellBack = true;
              log('warn', 'ai', `Model fallback: ${problem}`, { from: model, to: fallback, iteration });
              record('fallback', { name: problem.slice(0, 80), detail: { reason: problem, from: model, to: fallback, iteration }, ok: true });
              model = fallback;
              if (streamed) sendEvent('reset', {});
              maxIterations++;
              continue;
            }
            log('warn', 'ai', `Model fallback skipped after a write: ${problem}`, { model, iteration });
            record('fallback', { name: problem.slice(0, 80), detail: { reason: problem, from: model, skipped: 'a record was already written this turn', iteration }, ok: false });
            if (!hasToolCalls) {
              if (streamed) sendEvent('reset', {});
              finish(writtenSummary(written), false);
              return;
            }
          }

          // No tool calls — final response
          if (!hasToolCalls) {
            log('info', 'api', `Chat complete`, {
              iterations: iteration,
              responseLength: assistantMessage.content.length,
            }, Date.now() - requestStart);
            finish(assistantMessage.content);
            return;
          }

          // Anything said before the tool calls is working-out, not the
          // reply. Clear it so the reply does not start halfway down.
          if (streamed) sendEvent('reset', {});

          // Execute tool calls in parallel
          conversationMessages.push({
            role: 'assistant',
            content: assistantMessage.content || null,
            tool_calls: assistantMessage.tool_calls,
          });
          const toolCalls = assistantMessage.tool_calls as ToolCall[];

          const firstToolName = toolCalls[0]?.function?.name;
          const statusMsg = TOOL_STATUS[firstToolName] || 'Working...';
          sendEvent('status', {
            message: toolCalls.length > 1
              ? `${statusMsg} (${toolCalls.length} operations)`
              : statusMsg,
          });

          const results = await Promise.all(
            toolCalls.map(async (toolCall) => {
              let args: Record<string, unknown>;
              try {
                args = JSON.parse(toolCall.function.arguments || '{}');
              } catch {
                args = {};
              }

              const toolStart = Date.now();
              let result: unknown;
              const toolName = toolCall.function.name;
              const argsText = JSON.stringify(args);
              /** Shown to the AI Builder live, and kept in the action log. */
              const report = (ok: boolean, error?: string) => {
                const ms = Date.now() - toolStart;
                sendEvent('tool', { call: { name: toolName, args: argsText.slice(0, 600), ok, error, ms } });
                record('tool_call', {
                  name: toolName,
                  detail: { module: args.module ?? args.parent_module ?? null, args: argsText.slice(0, 2000), error },
                  ok,
                  durationMs: ms,
                });
              };

              log('info', 'tool', `Calling ${toolCall.function.name}`, {
                args: JSON.stringify(args).slice(0, 1000),
              });

              // RBAC enforcement on tool calls for non-admin users
              if (!isAdmin(authUser)) {
                const rbacError = await enforceToolRBAC(authUser, toolCall.function.name, args);
                if (rbacError) {
                  log('warn', 'tool', `RBAC blocked: ${toolCall.function.name}`, { reason: rbacError });
                  report(false, `Refused: ${rbacError}`);
                  return {
                    role: 'tool' as const,
                    tool_call_id: toolCall.id,
                    content: JSON.stringify({ error: rbacError }),
                  };
                }
              }

              // lookup_customer is the portal's own tool: several searches
              // run together, scoped to the caller inside lookupCustomer.
              // A repeated Products read is answered from memory.
              const run = () => toolName === 'lookup_customer'
                ? lookupCustomer(authUser, args)
                : cachedProductRead(toolName, args, () => executeZohoTool(toolName, args));

              try {
                result = await run();

                const resultStr = JSON.stringify(result);
                log('info', 'tool', `${toolCall.function.name} success`, {
                  resultLength: resultStr.length,
                  resultPreview: resultStr.slice(0, 500),
                }, Date.now() - toolStart);
              } catch (error) {
                log('error', 'tool', `${toolCall.function.name} failed`, {
                  error: error instanceof Error ? error.message : String(error),
                  args: JSON.stringify(args).slice(0, 200),
                }, Date.now() - toolStart);

                if (error instanceof Error && error.message === 'NOT_AUTHENTICATED') {
                  result = { error: 'Zoho CRM is not connected.' };
                } else if (error instanceof Error && error.message.includes('session')) {
                  resetSession();
                  try {
                    result = await run();
                  } catch (retryError) {
                    result = { error: retryError instanceof Error ? retryError.message : 'Tool failed after retry' };
                  }
                } else {
                  result = { error: error instanceof Error ? error.message : 'Tool execution failed' };
                }
              }

              const failure = (result as { error?: unknown } | null)?.error;
              report(!failure, failure ? String(failure).slice(0, 300) : undefined);

              // Post-execution: drop records belonging to other partners.
              // No allowedResellerIds guard here — a non-admin scoped to
              // nothing is refused upstream, and skipping the filter for one
              // would have returned every record unscoped.
              if (!isAdmin(authUser)) {
                result = await filterResultsForRBAC(authUser, toolCall.function.name, args, result);
              }

              let content = typeof result === 'string' ? result : JSON.stringify(result);

              if (!failure && MEMO_TOOLS.has(toolName)) {
                lookups.push({ name: toolName, args: argsText, result });
              }

              // What was written is remembered too: for the next turn (so it
              // is never searched for again) and for this one (so a reply
              // that fails after it can still say what exists).
              if (!failure && WRITE_TOOLS.has(toolName)) {
                const records = writtenRecords(toolName, args, result);
                if (args.module === 'Invoices' && records.length > 0) {
                  // Read each order back once, here, for its line ids — the
                  // write result has none, and without them every later edit
                  // starts with a get_record just to find one.
                  await Promise.all(records.map(async (rec) => {
                    const invoice = await fetchRecord('Invoices', rec.id);
                    if (invoice) rec.fields = { ...invoiceSnapshot(invoice), id: rec.id };
                  }));
                  content += `\n\ninvoice_now: ${JSON.stringify(records.map((rec) => rec.fields))}`;
                }
                if (records.length > 0) {
                  written.push(...records);
                  lookups.push({
                    name: `${records[0].action} ${records[0].module}`,
                    args: '',
                    result: { module: records[0].module, action: records[0].action, records: records.map((rec) => rec.fields) },
                  });
                }
              }
              if (!failure && toolName === 'call_renewal_function') {
                // It creates orders, so it counts as a write for the
                // never-run-twice rule, and its result is carried forward.
                written.push({ module: 'Renewal', action: 'created', id: '', fields: {} });
                lookups.push({ name: 'created renewal order', args: argsText, result });
              }

              return {
                role: 'tool' as const,
                tool_call_id: toolCall.id,
                content,
              };
            })
          );

          for (const r of results) {
            conversationMessages.push(r);
          }
        }

        log('warn', 'api', 'Hit max iterations', { iterations: iteration }, Date.now() - requestStart);
        record('error', { name: 'max_iterations', detail: { iterations: iteration }, ok: false });
        finish(
          written.length > 0
            ? writtenSummary(written)
            : 'Reached the maximum number of operations. Please try again.',
          false
        );
      } catch (error) {
        log('error', 'api', 'Chat API error', {
          error: error instanceof Error ? error.message : String(error),
        }, Date.now() - requestStart);
        sendEvent('error', {
          error: error instanceof Error ? error.message : 'Internal server error',
          // Offering "Try again" after a write could write it twice.
          retry: written.length === 0,
        });
        controller.close();
      }
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    },
  });
}
