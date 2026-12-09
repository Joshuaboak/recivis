/**
 * assistant-lookups.ts — the Order Assistant's shortcuts round slow CRM calls.
 *
 * Every Zoho call costs about a second, and the assistant used to make them one
 * at a time: its own partner record on every turn, then a contact search, a
 * domain search, a name search, the account, its contacts, its assets. Three
 * things here cut that down:
 *
 * 1. `resellerContext` — the caller's own partner record(s), put in the system
 *    prompt so they are never fetched by the model at all.
 * 2. `lookupCustomer` — one tool call that runs the whole "who is this
 *    customer" search in parallel on the server.
 * 3. `buildLookupMemo` — what a turn looked up, handed back to the chat so the
 *    next turn still has the record ids. The conversation the model is sent
 *    holds only the text of earlier replies, not their tool results, which is
 *    why it used to search for the same account again before creating an order.
 *
 * None of this widens what anybody can read. The lookup applies the same
 * Reseller scope as the plain tools (`resellerScopeCriteria` going in,
 * `filterToScope` coming out), and the memo is built from results that have
 * already been through the route's filter.
 */

import { executeZohoTool, parseMcpResult } from './zoho';
import { isAdmin, type AuthUser } from './api-auth';
import { NOT_YOURS, fetchRecord, filterToScope, resellerScopeCriteria } from './record-access';
import { emailDomain, isMatchableDomain } from './email-domain';

type CrmRecord = Record<string, unknown>;

// --- 1. The caller's partner records ---------------------------------------

const RESELLER_TTL_MS = 10 * 60 * 1000;
/** A distributor's first message fetches each partner once; past this many the rest are left to get_record. */
const MAX_CONTEXT_RESELLERS = 25;
const resellerCache = new Map<string, { at: number; record: CrmRecord | null }>();

async function cachedReseller(id: string): Promise<CrmRecord | null> {
  const hit = resellerCache.get(id);
  if (hit && Date.now() - hit.at < RESELLER_TTL_MS) return hit.record;
  const record = await fetchRecord('Resellers', id);
  // A failed fetch is not remembered, so the next message tries again.
  if (record) resellerCache.set(id, { at: Date.now(), record });
  return record;
}

function lookupText(value: unknown): string {
  const lookup = value as { id?: string; name?: string } | null | undefined;
  if (!lookup?.id) return 'none';
  return `${lookup.name || 'unnamed'} (${lookup.id})`;
}

/**
 * The partner records this caller works under, as a block for the system
 * prompt. Their own partner, plus — for a distributor — each partner in their
 * allowed list. Empty when there is nothing to add.
 *
 * These are records the caller may already read with get_record; putting them
 * here only saves the call.
 */
export async function resellerContext(user: AuthUser): Promise<string> {
  // CSA roles have no allowed list (they see everything), only perhaps a
  // partner of their own.
  const ids = Array.from(
    new Set([...(user.resellerId ? [user.resellerId] : []), ...user.allowedResellerIds])
  );
  if (ids.length === 0) return '';

  const shown = ids.slice(0, MAX_CONTEXT_RESELLERS);
  const records = await Promise.all(shown.map(cachedReseller));
  const lines = records
    .map((r, i) => {
      if (!r) return null;
      const own = shown[i] === user.resellerId ? ' (the user\'s own partner)' : '';
      return `- id ${shown[i]}${own}: Name: ${r.Name ?? ''}; Region: ${r.Region ?? ''}; Currency: ${r.Currency ?? ''}; Direct_Customer_Contact: ${!!r.Direct_Customer_Contact}; Partner_Category: ${r.Partner_Category ?? ''}; Distributor: ${lookupText(r.Distributor)}; Can_Purchase_on_Credit: ${!!r.Can_Purchase_on_Credit}`;
    })
    .filter(Boolean);
  if (lines.length === 0) return '';

  const more = ids.length > shown.length
    ? `\n(${ids.length - shown.length} more partners in the allowed list are not shown; fetch one of those with get_record when an order needs it.)`
    : '';
  return `\n\n## Partner Records (already fetched)\nThese are the Resellers records for this user. Use them as they are — do not call get_record or search_records on Resellers for any id listed here.\n${lines.join('\n')}${more}`;
}

// --- 2. lookup_customer -----------------------------------------------------

const CONTACT_FIELDS = 'First_Name,Last_Name,Full_Name,Email,Title,Phone,Account_Name,Record_Status__s';
const ACCOUNT_FIELDS = 'Account_Name,Email_Domain,Billing_Street,Billing_City,Billing_State,Billing_Code,Billing_Country,Reseller,Primary_Contact,Secondary_Contact,Owner,Record_Status__s';
const ASSET_FIELDS = 'Name,Product,Status,Start_Date,Renewal_Date,Quantity,Serial_Key,Account,Reseller,Upgraded_To_Key,Renewal_Invoice_Generated,Not_Renewing_Asset,Record_Status__s';

/** Accounts returned with their contacts and assets. Past this they are listed by name only. */
const MAX_DETAILED_ACCOUNTS = 5;
const MAX_NAME_WORDS = 4;

/** Words that are in half the company names in the CRM and identify none of them. */
const NAME_NOISE = new Set([
  'the', 'and', 'for', 'von', 'van', 'del', 'des',
  'pty', 'ltd', 'limited', 'inc', 'incorporated', 'llc', 'llp', 'plc', 'corp', 'corporation',
  'company', 'group', 'holdings', 'gmbh', 'srl', 'sarl', 'sas', 'spa', 'bvba', 'oy', 'aps',
]);

/**
 * The words of a company name worth searching on, in order, without repeats.
 * Punctuation is dropped — it means something else inside Zoho search criteria.
 */
export function significantWords(companyName: string): string[] {
  const words = companyName
    .split(/[^\p{L}\p{N}]+/u)
    .filter(w => w.length >= 3 && !NAME_NOISE.has(w.toLowerCase()));
  const seen = new Set<string>();
  return words
    .filter(w => {
      const key = w.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, MAX_NAME_WORDS);
}

/** One search, as records. Zoho answers "nothing matched" with an error, so that is an empty list. */
async function search(args: Record<string, unknown>): Promise<CrmRecord[]> {
  try {
    return parseMcpResult(await executeZohoTool('search_records', args)).data;
  } catch {
    return [];
  }
}

const live = (records: CrmRecord[]) => records.filter(r => r.Record_Status__s !== 'Trash');

function slimLookup(value: unknown): { id: string; name?: string } | null {
  const lookup = value as { id?: string; name?: string } | null | undefined;
  return lookup?.id ? { id: lookup.id, name: lookup.name } : null;
}

function pick(record: CrmRecord, fields: string[], lookups: string[]): CrmRecord {
  const out: CrmRecord = { id: record.id };
  for (const f of fields) if (record[f] !== null && record[f] !== undefined && record[f] !== '') out[f] = record[f];
  for (const f of lookups) {
    const slim = slimLookup(record[f]);
    if (slim) out[f] = slim;
  }
  return out;
}

const slimContact = (c: CrmRecord) =>
  pick(c, ['First_Name', 'Last_Name', 'Full_Name', 'Email', 'Title', 'Phone'], ['Account_Name']);
const slimAccount = (a: CrmRecord) =>
  pick(
    a,
    ['Account_Name', 'Email_Domain', 'Billing_Street', 'Billing_City', 'Billing_State', 'Billing_Code', 'Billing_Country'],
    ['Reseller', 'Primary_Contact', 'Secondary_Contact', 'Owner']
  );
const slimAsset = (a: CrmRecord) =>
  pick(
    a,
    ['Name', 'Status', 'Start_Date', 'Renewal_Date', 'Quantity', 'Serial_Key', 'Renewal_Invoice_Generated', 'Not_Renewing_Asset'],
    ['Product', 'Upgraded_To_Key']
  );

/**
 * Find a customer from an email, a company name, or both — in one call.
 *
 * Runs together: the contact by email, accounts by the email's domain (not for
 * free-mail domains), and accounts whose name starts with each significant
 * word of the company name. Each matched account comes back with its contacts
 * and its assets.
 *
 * Scoping is done here, on the server, and is the same as the plain tools':
 * every account and asset search carries the caller's Reseller criteria, and
 * every result is passed through `filterToScope` regardless. A contact is only
 * returned with an account the caller has been shown to hold.
 */
export async function lookupCustomer(
  user: AuthUser,
  args: { email?: unknown; company_name?: unknown }
): Promise<CrmRecord> {
  const email = typeof args.email === 'string' ? args.email.trim() : '';
  const companyName = typeof args.company_name === 'string' ? args.company_name.trim() : '';
  if (!email && !companyName) return { error: 'Give an email, a company_name, or both.' };

  const scope = resellerScopeCriteria(user);
  if (scope === '') {
    return { error: 'Your account is not linked to a partner, so customer records are not available.' };
  }
  const scoped = (criteria: string) => (scope ? `(${criteria}and${scope})` : criteria);

  const domain = email ? emailDomain(email) : null;
  const words = companyName ? significantWords(companyName) : [];

  const [contactHits, domainHits, ...nameHits] = await Promise.all([
    email ? search({ module: 'Contacts', email, fields: CONTACT_FIELDS }) : Promise.resolve([]),
    isMatchableDomain(domain)
      ? search({ module: 'Accounts', criteria: scoped(`(Email_Domain:equals:${domain})`), fields: ACCOUNT_FIELDS })
      : Promise.resolve([]),
    ...words.map(word =>
      search({ module: 'Accounts', criteria: scoped(`(Account_Name:starts_with:${word})`), fields: ACCOUNT_FIELDS })
    ),
  ]);

  // Accounts from the searches, then the ones the matched contacts sit on.
  const accounts = new Map<string, CrmRecord>();
  for (const account of filterToScope(user, 'Accounts', live([...domainHits, ...nameHits.flat()]))) {
    accounts.set(String(account.id), account);
  }

  const contacts = live(contactHits);
  const contactAccountIds = Array.from(
    new Set(
      contacts
        .map(c => (c.Account_Name as { id?: string } | null)?.id)
        .filter((id): id is string => !!id && !accounts.has(id))
    )
  );
  const fetched = (await Promise.all(contactAccountIds.map(id => fetchRecord('Accounts', id))))
    .filter((a): a is CrmRecord => !!a);
  for (const account of filterToScope(user, 'Accounts', live(fetched))) {
    accounts.set(String(account.id), account);
  }

  const matchedContacts = contacts.filter(c => {
    const accountId = (c.Account_Name as { id?: string } | null)?.id;
    return !!accountId && accounts.has(accountId);
  });

  // The email belongs to somebody, but on an account this caller does not hold.
  if (accounts.size === 0 && contacts.length > 0 && !isAdmin(user)) {
    return {
      accounts: [],
      message: `The contact for this email is on an account assigned to another partner. Tell the user exactly: "${NOT_YOURS}" Do not describe the search.`,
    };
  }

  // The contact's own account first, then the rest as found.
  const first = new Set(matchedContacts.map(c => (c.Account_Name as { id: string }).id));
  const ordered = [
    ...Array.from(accounts.values()).filter(a => first.has(String(a.id))),
    ...Array.from(accounts.values()).filter(a => !first.has(String(a.id))),
  ];
  const detailed = ordered.slice(0, MAX_DETAILED_ACCOUNTS);

  const withDetail = await Promise.all(
    detailed.map(async account => {
      const id = String(account.id);
      const [accountContacts, assets] = await Promise.all([
        executeZohoTool('get_related_records', {
          parent_module: 'Accounts',
          parent_id: id,
          related_list: 'Contacts',
          fields: CONTACT_FIELDS,
        })
          .then(result => parseMcpResult(result).data)
          .catch(() => [] as CrmRecord[]),
        search({ module: 'Assets1', criteria: scoped(`(Account:equals:${id})`), fields: ASSET_FIELDS }),
      ]);
      return {
        ...slimAccount(account),
        contacts: live(accountContacts).map(slimContact),
        assets: filterToScope(user, 'Assets1', live(assets)).map(slimAsset),
      };
    })
  );

  const result: CrmRecord = {
    matched_contacts: matchedContacts.map(slimContact),
    accounts: withDetail,
  };
  if (ordered.length > detailed.length) {
    result.more_accounts = ordered.slice(MAX_DETAILED_ACCOUNTS).map(slimAccount);
    result.note = 'more_accounts are listed without contacts or assets. Call lookup_customer again with a narrower company_name for one of them.';
  }
  if (withDetail.length === 0) {
    result.message = 'No contact or account matched. Nothing was found in this partner\'s records.';
  }
  return result;
}

// --- 3. What a turn looked up or wrote, carried to the next turn ----------

const MEMO_OPEN = '<crm-lookups>';
const MEMO_CLOSE = '</crm-lookups>';
/** Past this the block is slimmed — by dropping fields, then whole entries. Never by cutting text. */
const MEMO_BUDGET = 30000;

/** Tools whose results are worth having on the next turn. */
export const MEMO_TOOLS = new Set([
  'lookup_customer', 'search_records', 'get_record', 'get_related_records', 'get_variables',
]);

/** Bookkeeping fields no later step reads. */
const NOISE_FIELDS = new Set([
  'Created_Time', 'Modified_Time', 'Created_By', 'Modified_By', 'Last_Activity_Time',
  'Tag', 'Locked__s', 'Layout', 'Exchange_Rate', 'Unsubscribed_Mode', 'Unsubscribed_Time',
  'Record_Image', 'Description', 'Terms_and_Conditions', 'Change_Log_Time__s', 'Last_Enriched_Time__s',
  'Enrich_Status__s', 'Data_Processing_Basis_Details', 'Data_Source',
]);

/**
 * What every record keeps however tight the budget is: enough to act on it
 * again without fetching it.
 */
const ESSENTIAL_FIELDS = new Set([
  'id', 'Name', 'Full_Name', 'First_Name', 'Last_Name', 'Email', 'Account_Name', 'Account',
  'Email_Domain', 'Reseller', 'Owner', 'Billing_Country', 'Primary_Contact', 'Secondary_Contact',
  'Contact_Name', 'Status', 'Start_Date', 'Renewal_Date', 'Serial_Key', 'Product', 'Quantity',
  'Product_Name', 'Product_Code', 'Unit_Price', 'Product_Active', 'Subject', 'Invoice_Date',
  'Due_Date', 'Invoice_Type', 'Purchase_Order', 'Currency', 'Grand_Total', 'Invoiced_Items',
  'List_Price', 'Contract_Term_Years', 'Asset_Code', 'Upgraded_To_Key', 'Region',
  'Renewal_Invoice_Generated', 'Not_Renewing_Asset', 'Company', 'Record_Status__s',
  // lookup_customer's own containers
  'accounts', 'contacts', 'assets', 'matched_contacts', 'more_accounts', 'message', 'note',
  // write entries
  'module', 'action', 'records', 'error', 'code', 'details', 'data', 'api_name', 'value', 'variables',
]);

const LONG_TEXT = 300;

/**
 * A CRM value with everything nobody will read taken out: nulls, empties,
 * `$`-prefixed metadata, bookkeeping fields, long free text. Lookups shrink to
 * id and name. With `essentialOnly`, records keep just the essential fields.
 * Values are dropped whole or kept whole — nothing is shortened.
 */
export function compactValue(value: unknown, essentialOnly = false): unknown {
  if (value === null || value === undefined || value === '') return undefined;
  if (Array.isArray(value)) {
    const items = value.map(v => compactValue(v, essentialOnly)).filter(v => v !== undefined);
    return items.length > 0 ? items : undefined;
  }
  if (typeof value === 'string') return value.length > LONG_TEXT ? undefined : value;
  if (typeof value !== 'object') return value;

  const record = value as CrmRecord;
  // A lookup: an id and a name, and nothing else worth keeping.
  if (typeof record.id === 'string' && typeof record.name === 'string' && Object.keys(record).length <= 4) {
    return { id: record.id, name: record.name };
  }

  const out: CrmRecord = {};
  for (const [key, raw] of Object.entries(record)) {
    if (key.startsWith('$') || NOISE_FIELDS.has(key)) continue;
    if (essentialOnly && !ESSENTIAL_FIELDS.has(key)) continue;
    const compact = compactValue(raw, essentialOnly);
    if (compact !== undefined) out[key] = compact;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** A tool result as data: the parsed MCP text when there is one, else the value itself. */
function resultData(result: unknown): unknown {
  if (typeof result === 'string') {
    try { return JSON.parse(result); } catch { return result; }
  }
  const texts = ((result as { content?: Array<{ text?: string }> } | null)?.content || [])
    .map(item => item.text)
    .filter((t): t is string => !!t);
  if (texts.length === 0) return result;
  try {
    const parsed = JSON.parse(texts[0]);
    // The paging envelope is not needed; the records are.
    return parsed && typeof parsed === 'object' && Array.isArray(parsed.data) && !parsed.message
      ? parsed.data
      : parsed;
  } catch {
    return texts.join('\n');
  }
}

export interface MemoEntry {
  name: string;
  args: string;
  result: unknown;
}

function memoLine(entry: MemoEntry, essentialOnly: boolean): string {
  const data = compactValue(resultData(entry.result), essentialOnly);
  return `${entry.name} ${entry.args.slice(0, 300)} => ${JSON.stringify(data ?? null)}`;
}

/**
 * The block appended to a reply (in what is sent to the model, never in what
 * the user sees) listing what that turn read from and wrote to the CRM. Empty
 * when it did neither. Results must already have been through the route's
 * RBAC filter.
 *
 * Every record is whole JSON. When the block is over budget the largest
 * entries are reduced to their essential fields; if that is still not enough,
 * the earliest reads are left out entirely and named, so the model knows to
 * fetch them rather than trust half a record. Writes are never left out.
 */
export function buildLookupMemo(entries: MemoEntry[], budget: number = MEMO_BUDGET): string {
  if (entries.length === 0) return '';

  const lines = entries.map(entry => memoLine(entry, false));
  const total = () => lines.reduce((sum, line) => sum + (line?.length ?? 0) + 1, 0);

  // Largest first: slimming one big search usually settles it.
  const bySize = lines.map((line, i) => ({ i, size: line.length })).sort((a, b) => b.size - a.size);
  for (const { i } of bySize) {
    if (total() <= budget) break;
    lines[i] = memoLine(entries[i], true);
  }

  const left: string[] = [];
  for (let i = 0; i < entries.length && total() > budget; i++) {
    if (!MEMO_TOOLS.has(entries[i].name)) continue; // a write
    left.push(`${entries[i].name} ${entries[i].args.slice(0, 120)}`);
    lines[i] = '';
  }

  const body = lines.filter(Boolean);
  if (left.length > 0) body.push(`(not carried, fetch again if needed: ${left.join('; ')})`);
  if (body.length === 0) return '';
  return `${MEMO_OPEN}\n${body.join('\n')}\n${MEMO_CLOSE}`;
}

/** Take any lookup block out of text the model wrote, so it never reaches the screen. */
export function stripLookupMemo(content: string): string {
  return content.replace(/<crm-lookups>[\s\S]*?(<\/crm-lookups>|$)/g, '').trimEnd();
}

// --- 4. What a turn wrote ---------------------------------------------------

/** The fields of a written record worth remembering, by module. */
const WRITE_FIELDS: Record<string, string[]> = {
  Contacts: ['First_Name', 'Last_Name', 'Email', 'Account_Name'],
  Accounts: ['Account_Name', 'Billing_Country', 'Owner', 'Primary_Contact', 'Reseller', 'Email_Domain'],
  Leads: ['First_Name', 'Last_Name', 'Email', 'Company', 'Reseller'],
};

const INVOICE_FIELDS = [
  'Subject', 'Status', 'Invoice_Date', 'Due_Date', 'Invoice_Type', 'Purchase_Order',
  'Account_Name', 'Contact_Name', 'Reseller', 'Currency', 'Grand_Total', 'Send_Invoice',
];
const LINE_FIELDS = [
  'Product_Name', 'Quantity', 'List_Price', 'Start_Date', 'Renewal_Date', 'Contract_Term_Years', 'Asset_Code', 'Total',
];

function take(record: CrmRecord, fields: string[]): CrmRecord {
  const out: CrmRecord = {};
  if (record.id) out.id = record.id;
  for (const field of fields) {
    const value = compactValue(record[field]);
    if (value !== undefined) out[field] = value;
  }
  return out;
}

/** An invoice as the next turn needs it: header, and each line with its own id. */
export function invoiceSnapshot(invoice: CrmRecord): CrmRecord {
  const lines = Array.isArray(invoice.Invoiced_Items) ? (invoice.Invoiced_Items as CrmRecord[]) : [];
  return { ...take(invoice, INVOICE_FIELDS), Invoiced_Items: lines.map(line => take(line, LINE_FIELDS)) };
}

/** One record a turn created or changed. */
export interface WrittenRecord {
  module: string;
  action: 'created' | 'updated';
  id: string;
  /** What to remember about it. */
  fields: CrmRecord;
}

/**
 * The records a create or update actually wrote, matched to what was sent.
 * Zoho answers one row per record, in order, each with its own SUCCESS or
 * error; only the successes come back from here.
 */
export function writtenRecords(
  toolName: string,
  args: Record<string, unknown>,
  result: unknown
): WrittenRecord[] {
  const moduleName = String(args.module || '');
  const sent = Array.isArray(args.records) ? (args.records as CrmRecord[]) : [];
  const data = resultData(result);
  const rows = Array.isArray(data) ? data : ((data as { data?: unknown[] } | null)?.data ?? []);
  if (!Array.isArray(rows)) return [];

  const written: WrittenRecord[] = [];
  rows.forEach((row, i) => {
    const answer = row as { code?: string; details?: { id?: string } } | null;
    const id = answer?.details?.id;
    if (answer?.code !== 'SUCCESS' || !id) return;
    written.push({
      module: moduleName,
      action: toolName === 'create_records' ? 'created' : 'updated',
      id,
      fields: { ...take(sent[i] || {}, WRITE_FIELDS[moduleName] || []), id },
    });
  });
  return written;
}

const PORTAL_PATHS: Record<string, string> = { Invoices: 'orders', Accounts: 'accounts', Leads: 'leads' };
const NOUNS: Record<string, string> = { Invoices: 'Order', Accounts: 'Customer', Contacts: 'Contact', Leads: 'Lead' };

/**
 * What to tell the user when a turn wrote to the CRM and then could not finish
 * its reply. Says what exists now and links it, so nobody creates it twice.
 * An order goes last, on a line of its own, which the chat draws as a button.
 */
export function writtenSummary(written: WrittenRecord[]): string {
  const seen = new Set<string>();
  const unique = written.filter(w => {
    // An order created and then updated in one turn is listed once, as created.
    const key = `${w.module}:${w.id}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const describe = (w: WrittenRecord) => {
    if (w.module === 'Renewal') return '- Renewal order generated — [open orders](/orders)';
    const noun = NOUNS[w.module] || w.module;
    const label = [w.fields.Subject, w.fields.Account_Name, w.fields.Email, w.fields.Company]
      .find((v): v is string => typeof v === 'string' && !!v.trim());
    const path = PORTAL_PATHS[w.module];
    const text = `${noun} ${w.action}${label ? `: ${label.trim()}` : ''}`;
    return path ? `- ${text} — [open](/${path}/${w.id})` : `- ${text}`;
  };
  const order = [...unique].reverse().find(w => w.module === 'Invoices');
  return [
    'The assistant could not finish its reply, but this was saved before it stopped:',
    '',
    ...unique.map(describe),
    '',
    'Nothing else was done. Check it before trying again, so it is not created twice.',
    ...(order ? ['', `[Open order](/orders/${order.id})`] : []),
  ].join('\n');
}

// --- 5. Product lookups, remembered ----------------------------------------

const PRODUCT_TTL_MS = 10 * 60 * 1000;
const productCache = new Map<string, { at: number; result: unknown }>();

/**
 * A Products read, answered from memory when the same one was made in the last
 * few minutes. Products are a shared catalogue with no partner data, so one
 * cache serves everyone. Only the model's own lookups come through here — the
 * price check on order creation reads the product fresh every time.
 */
export async function cachedProductRead(
  toolName: string,
  args: Record<string, unknown>,
  run: () => Promise<unknown>
): Promise<unknown> {
  if (args.module !== 'Products' || (toolName !== 'search_records' && toolName !== 'get_record')) return run();
  const key = `${toolName}:${JSON.stringify(args)}`;
  const hit = productCache.get(key);
  if (hit && Date.now() - hit.at < PRODUCT_TTL_MS) return hit.result;
  const result = await run();
  if (parseMcpResult(result).data.length > 0) productCache.set(key, { at: Date.now(), result });
  return result;
}
