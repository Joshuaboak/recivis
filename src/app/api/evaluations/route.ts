/**
 * POST /api/evaluations — Create an evaluation licence for an account.
 *
 * The licence is made by the CRM function `createevaluationlicensesforaccount`,
 * the same one the Asset Hub in Zoho uses. It owns which products an evaluation
 * is made of (Civil Site Design Plus is two licences), creates the keys on the
 * licensing server and sends no email: the partner sends the key afterwards
 * from the licence's own Send Key buttons.
 *
 * Flow:
 * 1. Validate permissions (canCreateEvaluations, canExtendEvaluations,
 *    maxEvaluationsPerAccount) and that the account belongs to the caller
 * 2. Run the function and report what it said
 */

import { NextRequest, NextResponse } from 'next/server';
import { requireAuth, isAdmin } from '@/lib/api-auth';
import { requirePartnerScope } from '@/lib/record-access';
import { parseMcpResult, callMcpTool, searchAllPages } from '@/lib/zoho';
import { log } from '@/lib/logger';
import { callZohoFunction, functionOutput } from '@/lib/zoho-functions';

/** The products the function has an evaluation for, by the name it expects. */
const EVALUATION_PRODUCTS = ['Civil Site Design', 'Civil Site Design Plus', 'Stringer', 'Corridor EZ'];

/** The lengths the function accepts. Anything past the first needs canExtendEvaluations. */
const EVALUATION_DAYS = [30, 60, 90, 120];

export async function POST(request: NextRequest) {
  const authResult = await requireAuth(request);
  if (authResult instanceof NextResponse) return authResult;
  const user = authResult;

  // A caller with no partner of their own sees no customer records. Without
  // this the scope checks below, written as `allowedResellerIds.length > 0`,
  // were skipped entirely for such a user.
  const unscoped = requirePartnerScope(user);
  if (unscoped) return unscoped;

  if (!user.permissions.canCreateEvaluations) {
    return NextResponse.json({ error: 'You do not have permission to create evaluations' }, { status: 403 });
  }

  try {
    const body = await request.json();
    const { accountId, product } = body;
    const days = body.days === undefined ? 30 : Number(body.days);

    if (!accountId || !EVALUATION_PRODUCTS.includes(product)) {
      return NextResponse.json({ error: 'accountId and a valid product are required' }, { status: 400 });
    }

    if (!EVALUATION_DAYS.includes(days)) {
      return NextResponse.json({ error: 'An evaluation can run for 30, 60, 90 or 120 days' }, { status: 400 });
    }

    if (days > 30 && !user.permissions.canExtendEvaluations) {
      return NextResponse.json({ error: 'You do not have permission to extend evaluations beyond 30 days' }, { status: 403 });
    }

    // Validate account ownership for non-admin users
    if (!isAdmin(user) && user.allowedResellerIds.length > 0) {
      const accResult = await callMcpTool('ZohoCRM_getRecord', {
        path_variables: { module: 'Accounts', recordId: accountId },
        query_params: { fields: 'Reseller' },
      });
      const accParsed = parseMcpResult(accResult);
      const accReseller = (accParsed.data[0] as Record<string, unknown>)?.Reseller as { id?: string } | null;
      if (accReseller?.id && !user.allowedResellerIds.includes(accReseller.id)) {
        return NextResponse.json({ error: 'Cannot create evaluations for this account' }, { status: 403 });
      }
    }

    // Check max evaluations per account (if not unlimited)
    const maxEvals = user.permissions.maxEvaluationsPerAccount;
    if (maxEvals !== -1) {
      // Searched by Account, not read off the related list: that list is hidden
      // on the Accounts layout and the CRM rejects a hidden list as invalid.
      const existing = await searchAllPages('Assets1', `(Account:equals:${accountId})`, 'id,Evaluation_License');
      const evalCount = existing.filter(a => a.Evaluation_License === true).length;

      if (evalCount >= maxEvals) {
        return NextResponse.json({
          // Zero is not an exhausted allowance, it is a limit nobody set. The
          // Restricted preset ships with one, so a partner granted the
          // permission without a limit is granted nothing.
          error: maxEvals === 0
            ? 'Evaluations are enabled for your partner account but its limit is set to 0, so none can be created. Ask your administrator to raise the evaluation limit.'
            : `Maximum evaluations per account reached (${maxEvals}). Contact your administrator.`,
        }, { status: 403 });
      }
    }

    const result = await callZohoFunction('createevaluationlicensesforaccount', {
      accountID: accountId,
      evaluationProduct: product,
      daysToExpire: days,
    });

    // The function answers in a sentence: "SUCCESS - Created <key>...", a note
    // that the licence server is slow and the key is still on its way, a
    // WARNING when only one of two licences was made, or "ERROR - <why>". A call
    // that never reached the function has no output, only Zoho's own code.
    const hasOutput = typeof result?.details?.output === 'string';
    const output = hasOutput ? functionOutput(result) : '';

    log('info', 'api', 'Evaluation function returned', {
      accountId,
      product,
      days,
      by: user.email,
      result: (output || JSON.stringify(result)).slice(0, 300),
    });

    if (!hasOutput) {
      return NextResponse.json(
        { error: 'The evaluation could not be created because the licence function did not run. Contact CSA.' },
        { status: 502 }
      );
    }

    if (output.startsWith('ERROR')) {
      return NextResponse.json({ error: output.replace(/^ERROR\s*-\s*/, '') }, { status: 502 });
    }

    return NextResponse.json({
      success: true,
      message: output.replace(/^(SUCCESS|WARNING)\s*-\s*/, ''),
      partial: output.startsWith('WARNING'),
    });
  } catch (error) {
    log('error', 'api', 'Evaluation creation failed', {
      error: error instanceof Error ? error.message : String(error),
    });
    return NextResponse.json({ error: 'Failed to create evaluation' }, { status: 500 });
  }
}
