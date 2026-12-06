/**
 * builder-access.ts — who may open the AI Builder.
 *
 * The Builder can rewrite what the Order Assistant is told for every user, so
 * who holds it is one setting rather than a permission scattered across roles.
 * `AI_BUILDER_ACCESS` decides:
 *
 *   all            — anyone who can use the assistant (the refinement phase)
 *   off            — nobody
 *   a@x.com,b@y.com — only these sign-in emails
 *
 * Unset means `all`, because that is the phase the portal is in. Narrowing it
 * to one account later is an environment change, not a deploy of new code.
 */

export function builderAccessAllowed(
  setting: string | undefined,
  user: { email: string; isDemo: boolean; canUseAssistant: boolean }
): boolean {
  // A practice account must not be able to change the real assistant.
  if (user.isDemo || !user.canUseAssistant) return false;

  const value = (setting ?? 'all').trim().toLowerCase();
  if (value === 'all' || value === '') return true;
  if (value === 'off') return false;

  return value
    .split(',')
    .map((email) => email.trim())
    .includes(user.email.trim().toLowerCase());
}
