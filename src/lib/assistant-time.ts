/**
 * assistant-time.ts — what day it is for the person talking to the assistant.
 *
 * The prompt used to say "today" from the server's UTC date. For a partner in
 * Melbourne that is yesterday until about 11:00 every morning, and "today"
 * feeds start dates, the standard year, Invoice_Date, Due_Date and every
 * "renewal date >= today" filter. So the day is worked out in the user's own
 * zone, fresh on every message.
 *
 * The zone comes from the browser. Without one it is guessed from the
 * partner's region, and failing that it is CSA's own. Never UTC.
 */

const DEFAULT_ZONE = 'Australia/Melbourne';

/** Where a region's partners mostly are — only used when the browser sent no zone. */
const REGION_ZONES: Record<string, string> = {
  ANZ: 'Australia/Melbourne',
  EU: 'Europe/Bucharest',
  NA: 'America/New_York',
  AS: 'Asia/Kolkata',
  INR: 'Asia/Kolkata',
  AF: 'Africa/Johannesburg',
  WW: DEFAULT_ZONE,
};

/** Zones that are UTC under another name. A browser reporting one tells us nothing about where the user is. */
const UTC_ZONES = new Set(['utc', 'etc/utc', 'gmt', 'etc/gmt', 'etc/universal', 'universal', 'zulu', 'etc/zulu', 'etc/greenwich', 'greenwich', 'etc/uct', 'uct']);

function usableZone(zone: unknown): zone is string {
  if (typeof zone !== 'string' || !zone || zone.length > 64) return false;
  if (UTC_ZONES.has(zone.toLowerCase())) return false;
  try {
    new Intl.DateTimeFormat('en-AU', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/** The zone to tell the time in: the browser's, else the region's, else CSA's. */
export function resolveTimeZone(browserZone: unknown, region: string | null | undefined): string {
  if (usableZone(browserZone)) return browserZone;
  return REGION_ZONES[(region || '').toUpperCase()] || DEFAULT_ZONE;
}

export interface AssistantNow {
  /** DD/MM/YYYY */
  todayAU: string;
  /** YYYY-MM-DD */
  todayISO: string;
  plus30AU: string;
  plus30ISO: string;
  /** HH:MM, 24-hour, in `zone`. */
  time: string;
  zone: string;
}

const pad = (n: number) => String(n).padStart(2, '0');

/** Today, thirty days on, and the time — all in one zone, from one instant. */
export function nowInZone(zone: string, at: Date = new Date()): AssistantNow {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', {
      timeZone: zone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    })
      .formatToParts(at)
      .map(p => [p.type, p.value])
  );
  const y = Number(parts.year);
  const m = Number(parts.month);
  const d = Number(parts.day);

  // Calendar arithmetic on the local date, not on the instant: thirty days
  // from "today here" must not shift with a daylight-saving change.
  const later = new Date(Date.UTC(y, m - 1, d + 30));
  const ly = later.getUTCFullYear();
  const lm = later.getUTCMonth() + 1;
  const ld = later.getUTCDate();

  return {
    todayAU: `${pad(d)}/${pad(m)}/${y}`,
    todayISO: `${y}-${pad(m)}-${pad(d)}`,
    plus30AU: `${pad(ld)}/${pad(lm)}/${ly}`,
    plus30ISO: `${ly}-${pad(lm)}-${pad(ld)}`,
    time: `${parts.hour}:${parts.minute}`,
    zone,
  };
}

/** The per-message date line. Kept out of the cached part of the prompt because it changes every minute. */
export function currentDateSection(now: AssistantNow): string {
  return `\n\n## Current Date\nToday's date: ${now.todayAU} (${now.todayISO}), ${now.time} ${now.zone}\nThis is the user's local date. Use it for every "today": start dates, Invoice_Date, Due_Date (${now.plus30AU}, ${now.plus30ISO}), order subjects and every comparison against a renewal date.`;
}
