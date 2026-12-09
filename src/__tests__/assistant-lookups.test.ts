/**
 * Tests for the Order Assistant's lookup shortcuts.
 *
 * lookup_customer runs several searches on the caller's behalf, so the cases
 * that matter are the scoping ones: every account and asset search must carry
 * the caller's Reseller criteria, and a record from another partner must not
 * come back even if Zoho returns it.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const executeZohoTool = vi.fn();
vi.mock('@/lib/zoho', async () => {
  const actual = await vi.importActual<typeof import('@/lib/zoho')>('@/lib/zoho');
  return { executeZohoTool, parseMcpResult: actual.parseMcpResult, searchAllPages: vi.fn() };
});
vi.mock('@/lib/db', () => ({ query: vi.fn(), initDB: vi.fn() }));

const { significantWords, lookupCustomer, resellerContext, buildLookupMemo, stripLookupMemo } =
  await import('@/lib/assistant-lookups');
const { lineItemMessage } = await import('@/components/chat/LineItemForm');
type AuthUser = Parameters<typeof lookupCustomer>[0];

const mcp = (data: unknown[]) => ({ content: [{ text: JSON.stringify({ data }) }] });
const partner = { role: 'standard', resellerId: 'res-1', allowedResellerIds: ['res-1'] } as AuthUser;

const mine = { id: 'acc-1', Account_Name: 'Northbridge Civil', Reseller: { id: 'res-1', name: 'Mine' }, Owner: { id: 'own-1', name: 'O' } };
const theirs = { id: 'acc-2', Account_Name: 'Northbridge Survey', Reseller: { id: 'res-9', name: 'Other' } };

beforeEach(() => executeZohoTool.mockReset());

describe('lineItemMessage', () => {
  it('sends the price in the field when it was not edited', () => {
    const text = lineItemMessage(
      { quantity: 1, startDate: '24/11/2026', endDate: '23/11/2027', price: '1530.00' },
      '1530.00'
    );
    expect(text).toBe('Quantity: 1\nStart date: 24/11/2026\nEnd date: 23/11/2027\nPrice: 1530.00');
    expect(text).not.toMatch(/default/i);
  });

  it('sends an edited price, and the pre-filled one when the field was cleared', () => {
    const values = { quantity: 2, startDate: '01/01/2027', endDate: '31/12/2027' };
    expect(lineItemMessage({ ...values, price: '900' }, '1530.00')).toContain('Price: 900');
    expect(lineItemMessage({ ...values, price: '  ' }, '1530.00')).toContain('Price: 1530.00');
  });
});

describe('significantWords', () => {
  it('drops company suffixes, short words, punctuation and repeats', () => {
    expect(significantWords('The Northbridge Civil (Aust) Pty. Ltd')).toEqual(['Northbridge', 'Civil', 'Aust']);
    expect(significantWords('ZOOM Proiect S.R.L. zoom')).toEqual(['ZOOM', 'Proiect']);
  });
});

describe('lookupCustomer', () => {
  it('asks for something to search on', async () => {
    expect(await lookupCustomer(partner, {})).toHaveProperty('error');
    expect(executeZohoTool).not.toHaveBeenCalled();
  });

  it('refuses a user scoped to no partner', async () => {
    const orphan = { role: 'standard', resellerId: null, allowedResellerIds: [] } as unknown as AuthUser;
    expect(await lookupCustomer(orphan, { company_name: 'Northbridge' })).toHaveProperty('error');
    expect(executeZohoTool).not.toHaveBeenCalled();
  });

  it('scopes every account and asset search, and drops what is not the caller\'s', async () => {
    executeZohoTool.mockImplementation(async (name: string, args: Record<string, unknown>) => {
      if (name === 'search_records' && args.module === 'Accounts') return mcp([mine, theirs, { ...mine, id: 'acc-3', Record_Status__s: 'Trash' }]);
      if (name === 'search_records' && args.module === 'Assets1') {
        return mcp([
          { id: 'as-1', Name: 'CSD', Reseller: { id: 'res-1' } },
          { id: 'as-2', Name: 'STR', Reseller: { id: 'res-9' } },
        ]);
      }
      if (name === 'get_related_records') return mcp([{ id: 'con-1', Email: 'a@northbridge.com', Account_Name: { id: 'acc-1' } }]);
      return mcp([]);
    });

    const result = await lookupCustomer(partner, { email: 'a@northbridge.com', company_name: 'Northbridge Civil Pty Ltd' });

    const searches = executeZohoTool.mock.calls
      .filter(([name, args]) => name === 'search_records' && args.module !== 'Contacts')
      .map(([, args]) => String(args.criteria));
    expect(searches.length).toBeGreaterThanOrEqual(4); // domain, two name words, assets
    for (const criteria of searches) expect(criteria).toContain('(Reseller:equals:res-1)');

    const accounts = result.accounts as Array<Record<string, unknown>>;
    expect(accounts.map(a => a.id)).toEqual(['acc-1']);
    expect((accounts[0].assets as Array<{ id: string }>).map(a => a.id)).toEqual(['as-1']);
    expect((accounts[0].contacts as Array<{ id: string }>).map(c => c.id)).toEqual(['con-1']);
    expect(JSON.stringify(result)).not.toContain('Northbridge Survey');
  });

  it('skips the domain search for a free-mail address', async () => {
    executeZohoTool.mockResolvedValue(mcp([]));
    await lookupCustomer(partner, { email: 'someone@gmail.com' });
    const criteria = executeZohoTool.mock.calls.map(([, args]) => String(args.criteria || ''));
    expect(criteria.some(c => c.includes('Email_Domain'))).toBe(false);
  });

  it('says only "another partner" when the contact sits on somebody else\'s account', async () => {
    executeZohoTool.mockImplementation(async (name: string, args: Record<string, unknown>) => {
      if (name === 'search_records' && args.module === 'Contacts') {
        return mcp([{ id: 'con-9', Full_Name: 'Sam Stranger', Email: 's@other.com', Account_Name: { id: 'acc-2', name: 'Northbridge Survey' } }]);
      }
      if (name === 'get_record') return mcp([theirs]);
      return mcp([]);
    });
    const result = await lookupCustomer(partner, { email: 's@other.com' });
    expect(result.accounts).toEqual([]);
    expect(JSON.stringify(result)).not.toMatch(/Stranger|Northbridge Survey/);
    expect(String(result.message)).toContain('assigned to another partner');
  });
});

describe('resellerContext', () => {
  it('lists the caller\'s partner with the fields an order needs', async () => {
    executeZohoTool.mockResolvedValue(
      mcp([{ id: 'res-1', Name: 'Mine', Region: 'EU', Currency: 'EUR', Direct_Customer_Contact: false, Partner_Category: 'Reseller', Distributor: { id: 'res-0', name: 'Dist' }, Can_Purchase_on_Credit: true }])
    );
    const text = await resellerContext(partner);
    expect(text).toContain('id res-1');
    expect(text).toContain('Currency: EUR');
    expect(text).toContain('Distributor: Dist (res-0)');
    expect(text).toContain('Can_Purchase_on_Credit: true');
  });

  it('is empty for a user with no partner', async () => {
    const admin = { role: 'admin', resellerId: null, allowedResellerIds: [] } as unknown as AuthUser;
    expect(await resellerContext(admin)).toBe('');
  });
});

describe('lookup memo', () => {
  it('carries results, cuts long ones short, and is empty with nothing to carry', () => {
    expect(buildLookupMemo([])).toBe('');
    const memo = buildLookupMemo([
      { name: 'search_records', args: '{"module":"Products"}', result: mcp([{ id: 'p-1' }]) },
      { name: 'lookup_customer', args: '{}', result: { accounts: [{ id: 'x'.repeat(7000) }] } },
    ]);
    expect(memo.startsWith('<crm-lookups>')).toBe(true);
    expect(memo).toContain('"id":"p-1"');
    expect(memo).toContain('[cut short]');
  });

  it('is stripped from anything the model writes itself', () => {
    expect(stripLookupMemo('Order created.\n\n<crm-lookups>\nx => y\n</crm-lookups>')).toBe('Order created.');
    expect(stripLookupMemo('Plain reply')).toBe('Plain reply');
  });
});
