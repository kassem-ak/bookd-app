import AsyncStorage from '@react-native-async-storage/async-storage';
import type { Person } from '../state/models';
import { distanceKmBetween, GeoPoint } from './geo';

// What Discover lists and in what order, and the radius kept on this device.

const RADIUS_KEY = 'bookd.discover.radiusKm';

/** The saved radius, or null when none was saved. */
export async function loadRadius(): Promise<number | null> {
  const km = Number(await AsyncStorage.getItem(RADIUS_KEY).catch(() => null));
  return km >= 1 && km <= 100 ? km : null;
}

export function saveRadius(km: number) {
  void AsyncStorage.setItem(RADIUS_KEY, String(km)).catch(() => {});
}

export type DiscoverEntry = { person: Person; index: number; distanceKm: number | null };

/** The whole name, against everything this person teaches or does. A part of
 *  a name is not a match: "Ball" is not Football. */
export function matchesSport(p: Person, sport: string) {
  if (sport === 'All') return true;
  const wanted = sport.trim().toLowerCase();
  return [p.sport, ...(p.teaches ?? []), ...(p.plays ?? []), ...p.tags]
    .some((name) => (name ?? '').trim().toLowerCase() === wanted);
}

/** A coach with no rate is not the cheapest one, so they sort last. */
export const costOf = (p: Person) => (Number(p.price) > 0 ? Number(p.price) : Number.MAX_SAFE_INTEGER);

/** Distance is known only for people who share their location, and only when
 *  the viewer has a position. The radius leaves everyone else in, and the ones
 *  it does leave out are counted so the page can say so. */
export function discoverEntries(
  people: Person[], points: Map<string, GeoPoint>, viewer: GeoPoint | null, radiusKm: number, sortBy: string | null,
): { shown: DiscoverEntry[]; hidden: number } {
  const all = people.map((person, index) => ({
    person, index, distanceKm: distanceKmBetween(viewer, points.get(person.id) ?? null),
  }));
  const shown = all.filter((entry) => entry.distanceKm === null || entry.distanceKm <= radiusKm);
  shown.sort((a, b) => {
    if (sortBy === 'price') return costOf(a.person) - costOf(b.person) || a.index - b.index;
    if (sortBy === 'rating') return b.person.rating - a.person.rating || a.index - b.index;
    if (sortBy === 'distance') {
      if (a.distanceKm !== null && b.distanceKm !== null) return a.distanceKm - b.distanceKm;
      if (a.distanceKm !== null) return -1;
      if (b.distanceKm !== null) return 1;
    }
    return a.index - b.index;
  });
  return { shown, hidden: all.length - shown.length };
}

/** "~4 km away": a shared position may be rounded to about a kilometre. */
export function distanceLabel(km: number | null) {
  if (km === null) return null;
  return km < 1 ? 'Under 1 km away' : `~${Math.round(km)} km away`;
}
