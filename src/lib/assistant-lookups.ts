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

// --- 3. What a turn looked up, carried to the next turn -------------------

const MEMO_OPEN = '<crm-lookups>';
const MEMO_CLOSE = '</crm-lookups>';
const MEMO_ENTRY_LIMIT = 6000;
const MEMO_TOTAL_LIMIT = 20000;

/** Read tools whose results are worth having on the next turn. */
export const MEMO_TOOLS = new Set([
  'lookup_customer', 'search_records', 'get_record', 'get_related_records', 'get_variables',
]);

/** The readable body of a tool result: the MCP text when there is one, else JSON. */
function resultText(result: unknown): string {
  if (typeof result === 'string') return result;
  const texts = ((result as { content?: Array<{ text?: string }> } | null)?.content || [])
    .map(item => item.text)
    .filter((t): t is string => !!t);
  return texts.length > 0 ? texts.join('\n') : JSON.stringify(result);
}

/**
 * The block appended to a reply (in what is sent to the model, never in what
 * the user sees) listing what that turn read from the CRM. Empty when it read
 * nothing. `result` must already have been through the route's RBAC filter.
 */
export function buildLookupMemo(entries: Array<{ name: string; args: string; result: unknown }>): string {
  const lines: string[] = [];
  let used = 0;
  for (const entry of entries) {
    let text = resultText(entry.result);
    if (text.length > MEMO_ENTRY_LIMIT) text = text.slice(0, MEMO_ENTRY_LIMIT) + ' …[cut short]';
    const line = `${entry.name} ${entry.args.slice(0, 400)} => ${text}`;
    if (used + line.length > MEMO_TOTAL_LIMIT) break;
    used += line.length;
    lines.push(line);
  }
  if (lines.length === 0) return '';
  return `${MEMO_OPEN}\n${lines.join('\n')}\n${MEMO_CLOSE}`;
}

/** Take any lookup block out of text the model wrote, so it never reaches the screen. */
export function stripLookupMemo(content: string): string {
  return content.replace(/<crm-lookups>[\s\S]*?(<\/crm-lookups>|$)/g, '').trimEnd();
}
