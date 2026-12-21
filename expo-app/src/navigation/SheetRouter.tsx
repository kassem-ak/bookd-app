import React, { useMemo, useState } from 'react';
import { SheetPresence } from '../components/Sheet';
import { RsvpSheet } from '../overlays/RsvpSheet';

/** Keeps the last sheet on screen while it slides away. */
export function SheetRouter({ id }: { id: string | null }) {
  const [shown, setShown] = useState(id);
  if (id && id !== shown) setShown(id);
  const presence = useMemo(() => ({ open: id !== null, onClosed: () => setShown(null) }), [id]);
  return (
    <SheetPresence.Provider value={presence}>
      {shown === 'rsvp' ? <RsvpSheet /> : null}
    </SheetPresence.Provider>
  );
}
