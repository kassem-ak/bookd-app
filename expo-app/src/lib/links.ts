import { Platform, Share } from 'react-native';

// Links to one person, community or event, for sending to somebody else.
//
// A query string and not a path: the site is one static page, and only its root
// exists on the host. The app answers the same query behind `bookd://`.

const SITE = 'https://www.app-bookd.com/';
export type LinkKind = 'person' | 'community' | 'event';
export type Link = { kind: LinkKind; id: string };
const PARAM: Record<LinkKind, string> = { person: 'p', community: 'c', event: 'e' };

export const linkQuery = (kind: LinkKind, id: string) => `?${PARAM[kind]}=${encodeURIComponent(id)}`;
export const shareLink = (kind: LinkKind, id: string) => `${SITE}${linkQuery(kind, id)}`;

/** The subject of a link, or null. The id ends up in queries, so anything that
 *  does not look like one of ours is not a link. */
export function readLink(url: string | null | undefined): Link | null {
  const found = /[?&]([pce])=([\w-]{1,80})(?=[&#]|$)/.exec(url ?? '');
  if (!found) return null;
  const kind = (Object.keys(PARAM) as LinkKind[]).find((key) => PARAM[key] === found[1]) as LinkKind;
  return { kind, id: found[2] };
}

/** Offer the link through the phone's or browser's own share sheet. Where there
 *  is none it is copied, and 'copied' is the caller's cue to say so. */
export async function share(kind: LinkKind, id: string, title: string): Promise<'shared' | 'copied' | 'dismissed'> {
  const url = shareLink(kind, id);
  if (Platform.OS !== 'web') {
    const result = await Share.share(Platform.OS === 'ios' ? { url, message: title } : { message: `${title}\n${url}` });
    return result.action === Share.dismissedAction ? 'dismissed' : 'shared';
  }
  if (navigator.share) {
    try {
      await navigator.share({ title, url });
      return 'shared';
    } catch (error) {
      if ((error as { name?: string })?.name === 'AbortError') return 'dismissed';
    }
  }
  await navigator.clipboard.writeText(url);
  return 'copied';
}
