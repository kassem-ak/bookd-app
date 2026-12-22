// The overlay stack: which full screens are open, in what order, and about whom.
//
// The top screen lives in the store's flat fields (`overlay`, `openId`, ...),
// because that is what every overlay reads. The ones underneath are frames
// that carry their own subject ids, so going back finds the right person or
// community as well as the right screen. Pure functions: the store applies
// what they return.

export const SUBJECT_KEYS = ['openId', 'shopId', 'chatId', 'communityId', 'eventId'] as const;
type SubjectKey = (typeof SUBJECT_KEYS)[number];
export type Subjects = Record<SubjectKey, string>;
export type Frame = Subjects & { key: number; overlay: string };
/** The screen on its way out, kept only while it animates. */
export type Leaving = { frame: Frame; how: 'pop' | 'replace' };
export type Nav = Subjects & {
  overlay: string | null;
  /** Identifies the top screen. 0 when no overlay is open. */
  frameKey: number;
  /** The screens under the top one, oldest first. */
  stack: Frame[];
  leaving: Leaving | null;
};

/** What each overlay is about. Two frames are the same screen when the overlay
 *  and this id match; an overlay not listed here has no subject. */
const SUBJECT: Record<string, SubjectKey> = {
  person: 'openId', booking: 'openId', partnerSession: 'openId', report: 'openId',
  shop: 'shopId',
  conversation: 'chatId',
  community: 'communityId', communityProfile: 'communityId', communityMembers: 'communityId',
  communityChat: 'communityId', editCommunity: 'communityId', createEvent: 'communityId',
  suggestEvent: 'communityId',
  event: 'eventId', manageEvent: 'eventId',
};
export const subjectOf = (overlay: string | null): SubjectKey | undefined =>
  (overlay ? SUBJECT[overlay] : undefined);

let lastKey = 0;

/** The open screens, top last. */
export function framesOf(nav: Nav): Frame[] {
  if (!nav.overlay) return [];
  const { overlay, frameKey: key, openId, shopId, chatId, communityId, eventId } = nav;
  return [...nav.stack, { key, overlay, openId, shopId, chatId, communityId, eventId }];
}

/** The store fields for a list of frames, top last. */
export function fromFrames(frames: Frame[]): Partial<Nav> {
  if (!frames.length) return { overlay: null, frameKey: 0, stack: [] };
  const { key, overlay, ...subjects } = frames[frames.length - 1];
  return { ...subjects, overlay, frameKey: key, stack: frames.slice(0, -1) };
}

const same = (a: Frame | undefined, b: Frame) => {
  if (!a || a.overlay !== b.overlay) return false;
  const subject = SUBJECT[b.overlay];
  return !subject || a[subject] === b[subject];
};

const goingAway = (frames: Frame[], how: Leaving['how']): Leaving | null =>
  (frames.length ? { frame: frames[frames.length - 1], how } : null);

function frameFor(nav: Nav, overlay: string, subjects: Partial<Subjects>): Frame {
  const { openId, shopId, chatId, communityId, eventId } = nav;
  lastKey += 1;
  return { openId, shopId, chatId, communityId, eventId, ...subjects, key: lastKey, overlay };
}

/** Open a screen over the current one. A second tap on the same thing does
 *  nothing, and opening the screen directly underneath goes back to it. */
export function pushFrame(nav: Nav, overlay: string, subjects: Partial<Subjects> = {}): Partial<Nav> {
  const frames = framesOf(nav);
  const next = frameFor(nav, overlay, subjects);
  if (same(frames[frames.length - 1], next)) return {};
  if (same(frames[frames.length - 2], next)) return popFrame(nav);
  return { ...fromFrames([...frames, next]), leaving: null };
}

/** Put a screen in the place of the current one: what follows a success. */
export function replaceFrame(nav: Nav, overlay: string, subjects: Partial<Subjects> = {}): Partial<Nav> {
  const frames = framesOf(nav);
  const next = frameFor(nav, overlay, subjects);
  if (same(frames[frames.length - 1], next)) return {};
  if (same(frames[frames.length - 2], next)) return popFrame(nav);
  return { ...fromFrames([...frames.slice(0, -1), next]), leaving: goingAway(frames, 'replace') };
}

export function popFrame(nav: Nav): Partial<Nav> {
  const frames = framesOf(nav);
  return { ...fromFrames(frames.slice(0, -1)), leaving: goingAway(frames, 'pop') };
}

export function clearFrames(nav: Nav): Partial<Nav> {
  return { ...fromFrames([]), leaving: goingAway(framesOf(nav), 'pop') };
}

/** Close every screen about something that no longer exists. */
export function dropSubject(nav: Nav, subject: SubjectKey, id: string): Partial<Nav> {
  const frames = framesOf(nav);
  const kept = frames.filter((frame) => SUBJECT[frame.overlay] !== subject || frame[subject] !== id);
  if (kept.length === frames.length) return {};
  const topGone = kept[kept.length - 1] !== frames[frames.length - 1];
  return { ...fromFrames(kept), leaving: topGone ? goingAway(frames, 'pop') : null };
}

/** Frames saved by an earlier page load, with fresh keys. Anything that is not
 *  a frame is dropped: the list comes out of browser storage. */
export function reviveFrames(saved: unknown): Frame[] {
  if (!Array.isArray(saved)) return [];
  return saved
    .filter((frame): frame is Frame => !!frame && typeof frame === 'object' && typeof frame.overlay === 'string')
    // An event form's draft and community live in the store, not the frame: a
    // reload would bring it back empty, and as a suggestion even for an admin.
    .filter((frame) => frame.overlay !== 'createEvent' && frame.overlay !== 'suggestEvent')
    .map((frame) => {
      const text = (key: SubjectKey) => (typeof frame[key] === 'string' ? frame[key] : '');
      lastKey += 1;
      return {
        key: lastKey, overlay: frame.overlay,
        openId: text('openId'), shopId: text('shopId'), chatId: text('chatId'),
        communityId: text('communityId'), eventId: text('eventId'),
      };
    });
}
