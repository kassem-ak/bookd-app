// Drawing a month, shared by the bookings calendar and the date picker.
//
// Hand-rolled rather than a calendar dependency: the whole of it is "which
// weekday does the 1st fall on, and how many days are in the month", and both
// come free from the Date constructor -- `new Date(y, m + 1, 0).getDate()` even
// handles leap years. A calendar library would be a bigger download than the
// feature.

export const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December'];

/** A local yyyy-mm-dd.
 *
 *  Never `toISOString().slice(0, 10)`: that converts to UTC first, so an
 *  evening anywhere east of it files the day as tomorrow -- and a coach closing
 *  "the 4th" would be open on it. */
export function dateKey(value: string | Date): string {
  const at = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(at.getTime())) return '';
  return `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, '0')}-${String(at.getDate()).padStart(2, '0')}`;
}

/** The cells of a month grid, Monday-first: leading blanks so the 1st lands on
 *  its own weekday, then every day of the month. Trailing blanks are not
 *  needed -- the grid simply ends. */
export function monthCells(year: number, month: number): (number | null)[] {
  // getDay() is Sunday-first; the app's week starts on Monday, the same as
  // `coach_availability.weekday`.
  const firstWeekday = (new Date(year, month, 1).getDay() + 6) % 7;
  // Day 0 of the next month is the last day of this one.
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const cells: (number | null)[] = Array.from({ length: firstWeekday }, () => null);
  for (let day = 1; day <= daysInMonth; day += 1) cells.push(day);
  return cells;
}

/** A session takes an hour; the server's private.session_length() says the same. */
export const SESSION_MINUTES = 60;

// ponytail: Lebanon's rule written out (UTC+2, +3 from the last Sunday of March
// to the last Sunday of October), because Intl time zones are not dependable on
// Hermes. Update it if Lebanon changes its clocks.
const lastSunday = (year: number, month: number) => {
  const last = new Date(Date.UTC(year, month + 1, 0));
  return last.getUTCDate() - last.getUTCDay();
};
function beirutOffsetHours(year: number, month: number, day: number): number {
  if (month < 2 || month > 9) return 2;
  if (month > 2 && month < 9) return 3;
  if (month === 2) return day >= lastSunday(year, 2) ? 3 : 2;
  return day >= lastSunday(year, 9) ? 2 : 3;
}

/** A yyyy-mm-dd and a slot label ("6:30 PM") as the instant it is in Beirut.
 *
 *  Sessions happen in Lebanon, and the server reads the hours, days off and
 *  label in Beirut time, so a phone set to another zone must not move them. */
export function beirutInstant(date: string, slot: string): string {
  const match = slot.match(/^(\d{1,2}):(\d{2})\s*(AM|PM)$/i);
  let hour = match ? Number(match[1]) : 12;
  const minute = match ? Number(match[2]) : 0;
  const meridiem = match?.[3]?.toUpperCase();
  if (meridiem === 'PM' && hour < 12) hour += 12;
  if (meridiem === 'AM' && hour === 12) hour = 0;
  const [year, month, day] = date.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day, hour - beirutOffsetHours(year, month - 1, day), minute)).toISOString();
}

/** The other way: an instant as its Beirut day (yyyy-mm-dd) and slot label. */
export function beirutParts(iso: string): { date: string; time: string } | null {
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return null;
  let local = new Date(at + 3 * 3600_000);
  if (beirutOffsetHours(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()) === 2) {
    local = new Date(at + 2 * 3600_000);
  }
  const pad = (n: number) => String(n).padStart(2, '0');
  const hour = local.getUTCHours();
  return {
    date: `${local.getUTCFullYear()}-${pad(local.getUTCMonth() + 1)}-${pad(local.getUTCDate())}`,
    time: `${hour % 12 || 12}:${pad(local.getUTCMinutes())} ${hour < 12 ? 'AM' : 'PM'}`,
  };
}

/** "Sat 4 Jan" for a yyyy-mm-dd day. */
export function dayLabel(key: string) {
  const [year, month, day] = key.split('-').map(Number);
  return new Date(year, month - 1, day).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
}

/** A local `YYYY-MM-DD` key's weekday, 0=Mon..6=Sun like `coach_availability`. */
export function weekdayOf(key: string): number {
  const [year, month, day] = key.split('-').map(Number);
  return (new Date(year, month - 1, day).getDay() + 6) % 7;
}
