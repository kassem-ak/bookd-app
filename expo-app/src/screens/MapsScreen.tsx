import React, { useEffect, useMemo, useState } from 'react';
import { Pressable, ScrollView, Text, View } from 'react-native';
import { Avatar, Button, Chip, Field, IconButton } from '../components/ui';
import { MapCanvas, MapMarker } from '../components/MapCanvas';
import { useSports } from '../components/useSports';
import { track } from '../lib/analytics';
import { getDevicePoint, GeoPoint } from '../lib/geo';
import { fetchPeopleOnMap, MapPerson } from '../lib/queries';
import { initials } from '../state/models';
import { useStore } from '../state/store';
import { column } from '../components/shell';
import { alpha, columnWidth, useTheme } from '../theme';

// Gym training stays as a curated grouping: it covers several taxonomy entries rather
// than one, which is why it has its own pattern in the filter below. The rest
// are derived from the live taxonomy at render time, so a sport an admin
// approves becomes a filter chip without a rebuild.
const GYMS = 'GYM TRAINING';

// Where the map opens when we know nothing at all: no device position and
// nobody sharing one. Zoomed far enough out to be honest about that rather than
// pretending to know a city.
const WORLD: GeoPoint = { latitude: 20, longitude: 0 };

export function MapsScreen({ loadError, onRetry }: { loadError?: string | null; onRetry?: () => void }) {
  const { c, t } = useTheme();
  const s = useStore();
  const [filter, setFilter] = useState<string | null>(null);
  const { sports } = useSports();
  const areaFilters = [GYMS, ...(sports ?? []).map((sport) => sport.name.toUpperCase())];
  const [query, setQuery] = useState('');
  const q = query.trim().toLowerCase();

  const [me, setMe] = useState<GeoPoint | null>(null);
  const [people, setPeople] = useState<MapPerson[] | null>(null);
  const [peopleError, setPeopleError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [selected, setSelected] = useState<MapPerson | null>(null);
  const [center, setCenter] = useState<GeoPoint>(WORLD);

  useEffect(() => {
    let active = true;
    getDevicePoint().then((point) => {
      if (!active || !point) return;
      setMe(point);
      setCenter(point);
    });
    return () => { active = false; };
  }, []);

  useEffect(() => {
    let active = true;
    setPeopleError(null);
    fetchPeopleOnMap()
      .then((rows) => { if (active) setPeople(rows); })
      .catch(() => { if (active) { setPeople([]); setPeopleError('People on the map could not load.'); } });
    return () => { active = false; };
  }, [attempt]);

  const shown = useMemo(() => (people ?? []).filter((person) => {
    const sport = (person.sport ?? '').toLowerCase();
    const matchesArea = !filter || (filter === GYMS
      ? /gym|strength|calisthenics|fitness/.test(sport)
      : sport.includes(filter.toLowerCase()));
    return matchesArea && (!q || `${person.name} ${sport}`.toLowerCase().includes(q));
  }), [people, filter, q]);

  // Nobody has a device position and nobody is sharing: open on the first
  // person we do have rather than the middle of the ocean.
  useEffect(() => {
    if (me || !shown.length) return;
    setCenter({ latitude: shown[0].latitude, longitude: shown[0].longitude });
  }, [me, shown]);

  const markers: MapMarker[] = [
    ...shown.map((person) => ({
      key: person.id,
      point: { latitude: person.latitude, longitude: person.longitude },
      label: [person.name, person.role === 'coach' ? 'coach' : 'member', person.sport]
        .filter(Boolean).join(', '),
      onPress: () => setSelected(person),
      render: () => (
        <View style={{ alignItems: 'center' }}>
          {/* An 'area' subject is drawn inside a halo, so a pin is never read
              as more precise than the person agreed to share. */}
          {person.shareLevel === 'area' && (
            <View style={{ position: 'absolute', width: 60, height: 60, borderRadius: 999, top: -8, backgroundColor: alpha(c.accent, 0.16) }} />
          )}
          <Avatar initials={initials(person.name)} avatarUrl={person.avatarUrl} size={44} radius={999} />
        </View>
      ),
    })),
    ...(me ? [{
      key: 'me',
      point: me,
      render: () => (
        <View style={{ alignItems: 'center', justifyContent: 'center', width: 44, height: 44 }}>
          <View style={{ width: 44, height: 44, borderRadius: 999, position: 'absolute', backgroundColor: alpha(c.volt, 0.25) }} />
          <View style={{ width: 16, height: 16, borderRadius: 999, backgroundColor: c.volt, borderWidth: 2, borderColor: c.ink }} />
        </View>
      ),
    }] : []),
  ];

  // The card is about a pin, so it goes when the filter takes the pin away.
  const open = shown.find((person) => person.id === selected?.id);

  const status = loadError ?? peopleError
    ?? (people === null ? 'Loading people…'
      : shown.length === 0
        ? (q || filter ? 'Nothing matches that search.'
          : 'Nobody nearby is sharing their location yet.')
        : null);

  return (
    <View style={{ flex: 1 }}>
      <MapCanvas
        center={center}
        markers={markers}
        initialZoom={me ? 13 : 4}
        onRecenter={me ? () => setCenter({ ...me }) : undefined}
      />

      {/* Two views: the strip spans the window so the inner one can be centred,
          and lets a drag that starts beside it through to the map. */}
      <View pointerEvents="box-none" style={{ position: 'absolute', top: 24, left: 18, right: 18 }}>
      <View pointerEvents="box-none" style={column(columnWidth.form)}>
        <Field value={query} onChange={setQuery} placeholder="Search people or sports" icon="search" />
        <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ marginTop: 6 }} contentContainerStyle={{ gap: 5, alignItems: 'center' }}>
          {areaFilters.map((label, index) => (
            <Chip key={label} label={label} active={filter === label}
              accessibilityLabel={`Filter by ${label === GYMS ? 'gyms' : label.toLowerCase()}`}
              onPress={() => {
                track('maps_filter_used', { selected_index: index, active: filter !== label });
                setFilter(filter === label ? null : label);
              }} />
          ))}
        </ScrollView>

        {status && (
          <View style={{ marginTop: 8, alignSelf: 'flex-start', backgroundColor: c.bg, borderColor: c.line, borderWidth: 1, borderRadius: 12, paddingHorizontal: 12, paddingVertical: 8 }}>
            <Text accessibilityLiveRegion="polite" style={[t.bodySm, { color: c.txt2 }]}>{status}</Text>
            {(loadError || peopleError) && (
              <Button label="Try again" icon="refresh-cw" tone="danger"
                accessibilityLabel="Try loading the map again"
                onPress={() => { setAttempt(attempt + 1); onRetry?.(); }} />
            )}
          </View>
        )}

        {!me && people !== null && (
          <Button label="Share my location" icon="map-pin" style={{ marginTop: 8 }}
            accessibilityLabel="Share my location. Opens Edit profile"
            onPress={() => s.openOverlay('editProfile')} />
        )}
      </View>
      </View>

      {open && (
        <View pointerEvents="box-none" style={{ position: 'absolute', left: 18, right: 18, bottom: 18 }}>
          <View style={[column(columnWidth.form), { backgroundColor: c.bg, borderColor: c.line, borderWidth: 1, borderRadius: 18, padding: 14, flexDirection: 'row', alignItems: 'center', gap: 12 }]}>
            <Pressable accessibilityRole="button" accessibilityLabel={`Open ${open.name}`}
              onPress={() => s.openPerson(open.id)}
              style={{ flex: 1, flexDirection: 'row', alignItems: 'center', gap: 12 }}>
              <Avatar initials={initials(open.name)} avatarUrl={open.avatarUrl} size={44} radius={14} />
              <View style={{ flex: 1 }}>
                <Text style={[t.name, { color: c.txt }]}>{open.name}</Text>
                <Text style={[t.bodySm, { color: c.txt2 }]}>
                  {open.role === 'coach' ? 'Coach' : 'Member'}{open.sport ? ` · ${open.sport}` : ''}
                </Text>
                <Text style={[t.caption, { color: c.txt3, marginTop: 2 }]}>
                  {open.shareLevel === 'exact' ? 'Sharing a pin' : 'Sharing an approximate area (~1 km)'}
                </Text>
              </View>
            </Pressable>
            <IconButton icon="x" accessibilityLabel="Close" onPress={() => setSelected(null)} />
          </View>
        </View>
      )}
    </View>
  );
}
