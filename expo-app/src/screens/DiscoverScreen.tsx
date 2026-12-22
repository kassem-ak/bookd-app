import React, { useEffect, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import {
  Avatar, Button, Card, Chip, CoverPhoto, Field, Icon, MicroBadge, Note, PhotoScrim, pillBlur, Row, SectionHeading, Segmented,
  SnapCarousel, Stars, StatusLine,
} from '../components/ui';
import { AdCarousel } from '../components/AdCard';
import { GeoPoint, getDevicePoint, refreshDevicePoint } from '../lib/geo';
import { discoverEntries, distanceLabel as labelFor, loadRadius, matchesSport, saveRadius } from '../lib/discover';
import { fetchPeopleOnMap } from '../lib/queries';
import { track } from '../lib/analytics';
import { Person, firstName, initials } from '../state/models';
import * as D from '../state/sampleData';
import { useSports } from '../components/useSports';
import { SportSearch } from '../components/SportSearch';
import { useStore } from '../state/store';
import { alpha, dark, fonts, useTheme } from '../theme';
import { RadiusSlider } from './AuthLanding';


function personMetaLabel(p: Person, distanceLabel?: string | null) {
  const parts = p.isCoach ? [p.sport] : [p.sport, p.goal ?? ''];
  if (distanceLabel) parts.push(distanceLabel);
  return parts.filter(Boolean).join(' - ');
}

export function DiscoverScreen({ loadError, onRetry }: { loadError?: string | null; onRetry?: () => void }) {
  const { c, t } = useTheme();
  const s = useStore();
  const isCoaches = s.mode === 'coaches';
  const setStoreValue = useStore((state) => state.set);
  const [devicePoint, setDevicePoint] = useState<GeoPoint | null | undefined>(undefined);
  // Bumped by the screen's retry, so the sponsored cards reload with the rest.
  const [adReloads, setAdReloads] = useState(0);
  const retry = onRetry ? () => { setAdReloads((n) => n + 1); onRetry(); } : undefined;
  const query = s.discSearch;
  const setQuery = (value: string) => {
    s.set('discSearch', value);
    track('discover_searched', { has_input: value.trim().length > 0 });
  };
  const q = query.trim().toLowerCase();
  // The filter used to be a fixed list in sampleData, so a sport an admin
  // approved never appeared here and could not be filtered for.
  const { sports, failed: sportsFailed, retry: retrySports } = useSports();
  const sportNames = ['All', ...(sports ?? []).map((sport) => sport.name)];
  // The filter is held by name (it predates ids here); the shared search works
  // in ids, so the two are mapped at the edge rather than the store changed.
  const chosenSportId = (sports ?? []).find((sport) => sport.name === s.sport)?.id;
  const chooseSport = (name: string) => {
    if (name !== s.sport) track('discover_filter_changed', { filter: 'sport', selected_index: sportNames.indexOf(name) });
    s.set('sport', name);
    s.set('sportMenu', false);
  };

  const base = s.people(isCoaches ? 'coaches' : 'partners').filter((p) => matchesSport(p, s.sport) && (!q || `${p.name} ${p.sport} ${p.tags.join(' ')}`.toLowerCase().includes(q)));

  // Where people are comes from the map's own list, already rounded by the
  // server for anyone who chose "area". Nobody else has a distance.
  const [points, setPoints] = useState<Map<string, GeoPoint>>(new Map());
  useEffect(() => {
    let active = true;
    fetchPeopleOnMap()
      .then((rows) => { if (active) setPoints(new Map(rows.map((row) => [row.id, { latitude: row.latitude, longitude: row.longitude }]))); })
      .catch(() => {});
    return () => { active = false; };
  }, [s.authUid]);
  const anyPoint = base.some((p) => points.has(p.id));

  useEffect(() => {
    if (!anyPoint) return;
    let active = true;
    getDevicePoint().then((point) => { if (active) setDevicePoint(point); });
    return () => { active = false; };
  }, [anyPoint]);
  const useMyLocation = () => { void refreshDevicePoint().then(setDevicePoint); };

  // The radius is kept on this device, so it is the same after a restart.
  const [radiusOpen, setRadiusOpen] = useState(false);
  useEffect(() => {
    void loadRadius().then((km) => { if (km) setStoreValue('searchRadius', km); });
  }, [setStoreValue]);
  const setRadius = (km: number) => {
    setStoreValue('searchRadius', km);
    saveRadius(km);
  };

  const viewer = devicePoint ?? null;
  // Distance is offered once anyone listed shares where they are.
  const sortOffered = [...(isCoaches ? ['rating', 'price'] : []), ...(anyPoint ? ['distance'] : [])];
  useEffect(() => {
    // Rating and Price disappear in Partners mode, but the stored key did not,
    // so the list stayed sorted by a chip that was no longer on screen.
    if (sortOffered.length > 0 && !sortOffered.includes(s.sortBy)) setStoreValue('sortBy', sortOffered[0]);
  }, [sortOffered.join(','), s.sortBy, setStoreValue]);
  const { shown: entries, hidden } = discoverEntries(base, points, viewer, s.searchRadius, s.sortBy);
  // Distance asked for, but this phone has not given a position.
  const needsLocation = s.sortBy === 'distance' && !viewer && anyPoint && devicePoint !== undefined;

  // Boosting buys the carousel, not a place out of the list: a boosted coach
  // or partner is still where the chosen sort puts them below.
  const featured = entries.filter((entry) => entry.person.boosted);
  const sortOptions = [
    ...(isCoaches ? [{ key: 'rating', label: 'Rating' }, { key: 'price', label: 'Price' }] : []),
    ...(anyPoint ? [{ key: 'distance', label: 'Distance' }] : []),
  ];
  const peopleLabel = isCoaches ? 'coaches' : 'training partners';
  const emptyMessage = !s.loaded.people
    ? `Loading ${peopleLabel}…`
    : base.length > 0 && entries.length === 0 ? `Nobody within ${s.searchRadius} km.`
    : q ? `No ${peopleLabel} match "${query.trim()}".`
      : s.sport === 'All' ? `No ${peopleLabel} listed yet.` : `No ${peopleLabel} listed for ${s.sport} yet.`;

  return (
    <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ paddingHorizontal: 18, paddingTop: 24, paddingBottom: 24 }}>
      <Row style={{ justifyContent: 'space-between', alignItems: 'flex-start' }} gap={12}>
        <View style={{ flex: 1 }}>
          <Text style={[t.bodySm, { color: c.txt2 }]}>{s.authName ? `Hey ${firstName(s.authName)}` : 'Let’s'}</Text>
          <Text style={[t.pageTitle, { color: c.txt, marginTop: 3 }]}>Find your coach{ '\n' }or partner</Text>
          {s.authLoc.trim() ? <Text style={[t.label, { color: c.accent, marginTop: 3 }]}>{s.authLoc.trim()}</Text> : null}
        </View>
        <Row gap={8}>
          <Pressable onPress={s.openNotifs} accessibilityRole="button" accessibilityLabel="Notifications"
            style={{ width: 44, height: 44, borderRadius: 14, backgroundColor: c.surface, borderColor: c.line, borderWidth: 1, alignItems: 'center', justifyContent: 'center' }}>
            <Icon name="bell" size={24} color={c.txt} />
          </Pressable>
          <Pressable onPress={() => s.set('tab', 'profile')} accessibilityRole="button" accessibilityLabel="Your profile"
            style={{ width: 44, height: 44, borderRadius: 14, backgroundColor: c.surface, borderColor: c.line, borderWidth: 1, alignItems: 'center', justifyContent: 'center' }}>
            <Icon name="user" size={24} color={c.txt} />
          </Pressable>
        </Row>
      </Row>

      <Row style={{ marginTop: 28, marginBottom: 12, justifyContent: 'space-between' }} gap={12}>
        <Text style={[t.caption, { color: c.txt2, flex: 1 }]}>Sport or hobby</Text>
        <View style={{ width: 150 }}>
          <Segmented options={[{ key: 'coaches', label: 'Coaches' }, { key: 'partners', label: 'Partners' }]}
            selected={s.mode} onSelect={(key) => {
              if (key !== s.mode) track('discover_filter_changed', { filter: 'mode', mode: key });
              s.set('mode', key);
            }} fontSize={13} pad={9} />
        </View>
      </Row>

      <Pressable onPress={() => s.set('sportMenu', !s.sportMenu)} accessibilityRole="button" accessibilityLabel={`Sport or hobby: ${s.sport === 'All' ? 'all' : s.sport}`} accessibilityState={{ expanded: s.sportMenu }} aria-expanded={s.sportMenu}
        // Gutter and height match the Field directly below, so the two stacked
        // controls start their text on the same line.
        style={{ flexDirection: 'row', alignItems: 'center', minHeight: 48, backgroundColor: c.surface, borderColor: c.line, borderWidth: 1, borderRadius: 999, paddingHorizontal: 14 }}>
        <Text style={[t.labelSm, { color: c.soft, flex: 1 }]}>{s.sport === 'All' ? 'All sports and hobbies' : s.sport}</Text>
        <Icon name={s.sportMenu ? 'chevron-up' : 'chevron-down'} size={20} color={c.txt3} />
      </Pressable>
      {s.sportMenu && (
        <Card style={{ marginTop: 8, padding: 6 }}>
          {/* Clearing the filter is not a sport, so it sits above the search. */}
          <Pressable accessibilityRole="button" accessibilityState={{ selected: s.sport === 'All' }}
            onPress={() => chooseSport('All')}
            style={{ paddingVertical: 11, paddingHorizontal: 10, borderRadius: 10, minHeight: 44, justifyContent: 'center', marginBottom: 6, backgroundColor: s.sport === 'All' ? alpha(c.volt, 0.1) : 'transparent' }}>
            <Text style={[t.label, { color: s.sport === 'All' ? c.accent : c.txt }]}>All sports and hobbies</Text>
          </Pressable>
          {!sports && !sportsFailed && <Text accessibilityLiveRegion="polite" style={[t.bodySm, { color: c.txt3, padding: 11 }]}>Loading sports and hobbies…</Text>}
          {sportsFailed && (
            <View style={{ padding: 11, gap: 10, alignItems: 'flex-start' }}>
              <Text style={[t.bodySm, { color: c.danger }]}>Sports and hobbies could not load.</Text>
              <Button label="Try again" icon="refresh-cw" tone="danger"
                accessibilityLabel="Retry loading sports and hobbies" onPress={retrySports} />
            </View>
          )}
          {/* The same search as every other picker: layered by kind and
              category, the engine behind it when nothing matches, and asking
              for a missing sport right here rather than on a separate form. */}
          {sports && (
            <View style={{ padding: 6 }}>
              <SportSearch
                sports={sports}
                single
                selected={chosenSportId ? [chosenSportId] : []}
                onPick={(id) => {
                  const picked = sports.find((sport) => sport.id === id);
                  if (picked) chooseSport(picked.name);
                }}
              />
            </View>
          )}
        </Card>
      )}
      <View style={{ marginTop: 10 }}>
        <Field value={query} onChange={setQuery} placeholder="Search people" icon="search" />
      </View>

      {/* Partners mode leads with the paid cards, as the design has it. Only
          fetched there: Coaches mode never shows them. */}
      {!isCoaches && <AdCarousel placement="discover" reloadKey={adReloads} style={{ marginTop: 26 }} />}
      {/* Keyed by mode so switching coaches|Partners starts the carousel back
          at its first card instead of reusing the other list's position. */}
      {featured.length > 0 && <View key={`featured-${s.mode}`}>
        <SectionHeading style={{ marginTop: 26, marginBottom: 11 }}>Featured {isCoaches ? 'coaches' : 'partners'}</SectionHeading>
        <SnapCarousel items={featured} keyOf={({ person }) => person.id} glow={14}
          renderItem={({ person, distanceKm }, width) => (
            <FeaturedPersonCard p={person} width={width} distanceLabel={labelFor(distanceKm)} onPress={() => s.openPerson(person.id, !isCoaches)} />
          )} />
      </View>}

      <Row style={{ marginTop: 26, marginBottom: 11, justifyContent: 'space-between', flexWrap: 'wrap' }} gap={8}>
        <SectionHeading>{s.loaded.people ? `${entries.length} ${entries.length === 1 ? (isCoaches ? 'coach' : 'partner') : (isCoaches ? 'coaches' : 'partners')}` : `All ${isCoaches ? 'coaches' : 'partners'}`}</SectionHeading>
        {base.length > 0 && <Row gap={4} style={{ flexWrap: 'wrap' }}>
          {sortOptions.map(({ key, label }) => (
            <Chip key={key} label={label} active={s.sortBy === key} onPress={() => {
              if (key !== s.sortBy) track('discover_sort_changed', { sort: key });
              setStoreValue('sortBy', key);
            }} />
          ))}
          {/* The radius only ever acts on distances it knows, so it is only
              offered once this phone has a position. */}
          {viewer && <Chip label={`Within ${s.searchRadius} km`} active={radiusOpen} onPress={() => setRadiusOpen(!radiusOpen)} />}
        </Row>}
      </Row>
      {viewer && radiusOpen && (
        <View style={{ marginBottom: 12 }}>
          <RadiusSlider value={s.searchRadius} onChange={setRadius} />
        </View>
      )}
      {needsLocation && base.length > 0 && (
        <View style={{ gap: 10, marginBottom: 12, alignItems: 'flex-start' }}>
          <StatusLine>Turn on location for BOOK'D to sort by distance. Only people who share their area have one.</StatusLine>
          <Button label="Use my location" icon="map-pin" onPress={useMyLocation} />
        </View>
      )}
      {loadError ? <View accessibilityRole="alert">
        <StatusLine>{loadError}</StatusLine>
        {retry && <Button label="Try again" icon="refresh-cw" tone="danger" onPress={retry} style={{ marginTop: 12 }} />}
      </View> : entries.length === 0 && (
        <View style={{ gap: 12, alignItems: 'flex-start' }}>
          <StatusLine>{emptyMessage}</StatusLine>
          {/* One way forward from each empty list. */}
          {s.loaded.people && q ? (
            <Button label="Clear search" icon="x" onPress={() => setQuery('')} />
          ) : s.loaded.people && s.sport !== 'All' ? (
            <Button label="Show all sports and hobbies" icon="list" onPress={() => chooseSport('All')} />
          ) : s.loaded.people && base.length === 0 && (
            <Button label={isCoaches ? 'See training partners' : 'See coaches'} icon="users"
              onPress={() => s.set('mode', isCoaches ? 'partners' : 'coaches')} />
          )}
        </View>
      )}
      <View style={{ gap: 12 }}>
        {entries.map(({ person, distanceKm }) => <PersonCard key={person.id} p={person} distanceLabel={labelFor(distanceKm)} onPress={() => s.openPerson(person.id, !isCoaches)} />)}
      </View>
      {/* Never hidden in silence: the radius says who it left out. */}
      {hidden > 0 && (
        <View style={{ gap: 10, marginTop: 14, alignItems: 'flex-start' }}>
          <StatusLine>{`${hidden} more ${hidden === 1 ? 'is' : 'are'} further than ${s.searchRadius} km.`}</StatusLine>
          {s.searchRadius < 100 && (
            <Button label="Search wider" icon="maximize-2"
              accessibilityLabel={`Widen the search to ${Math.min(s.searchRadius * 2, 100)} km`}
              onPress={() => setRadius(Math.min(s.searchRadius * 2, 100))} />
          )}
        </View>
      )}
    </ScrollView>
  );
}

// A boosted coach or training partner, as a photo card in the Featured carousel.
//
// Drawn dark in both themes: white type sits on the photo, held up by the
// scrim. The gold edge is a shadow on the outer view and the clipping on the
// inner one, because a view that clips also clips its own outer shadow.
function FeaturedPersonCard({ p, width, distanceLabel, onPress }: {
  p: Person; width: number; distanceLabel?: string | null; onPress: () => void;
}) {
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const photo = p.avatarUrl && p.avatarUrl !== failedUrl ? p.avatarUrl : null;
  const meta = personMetaLabel(p, distanceLabel);
  const hasPrice = p.isCoach && Number(p.price) > 0;
  const level = !p.isCoach && p.level ? p.level : null;
  const rating = p.reviews > 0 ? `${p.rating.toFixed(1)} (${p.reviews})` : null;
  return (
    <Pressable onPress={onPress} accessibilityRole="button"
      accessibilityLabel={[`${p.name}, boosted ${p.isCoach ? 'coach' : 'training partner'}`, meta, rating && `rated ${rating}`,
        hasPrice && `$${p.price} per session`, level].filter(Boolean).join(', ')}
      style={{
        width,
        height: 228,
        borderRadius: 22,
        borderWidth: 1,
        borderColor: 'rgba(242,200,75,0.45)',
        backgroundColor: dark.surface2,
        boxShadow: '0 0 16px rgba(242,200,75,0.22), inset 0 0 12px rgba(242,200,75,0.12)',
      }}>
      <View style={[StyleSheet.absoluteFill, { borderRadius: 21, overflow: 'hidden' }]}>
        {photo ? (
          <CoverPhoto uri={photo} onError={() => setFailedUrl(photo)} />
        ) : (
          // No photo: the initials, large, where the face would be.
          <View style={[StyleSheet.absoluteFill, { backgroundColor: dark.avatarBg, alignItems: 'center', paddingTop: 44 }]}>
            <Text style={{ fontFamily: fonts.archivo800, fontSize: 56, color: 'rgba(255,255,255,0.22)' }}>{initials(p.name)}</Text>
          </View>
        )}
        <PhotoScrim from={0.35} opacity={0.92} />
      </View>

      <View style={[{ position: 'absolute', top: 12, left: 12, backgroundColor: 'rgba(13,14,17,0.72)', borderRadius: 999, paddingHorizontal: 10, paddingVertical: 5 }, pillBlur]}>
        <Text style={{ fontFamily: fonts.archivo800, fontSize: 9, letterSpacing: 0.8, color: dark.amber }}>BOOSTED</Text>
      </View>

      <View style={{ position: 'absolute', left: 16, right: 16, bottom: 14, flexDirection: 'row', alignItems: 'flex-end', justifyContent: 'space-between', gap: 12 }}>
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text numberOfLines={1} style={{ fontFamily: fonts.archivo800, fontSize: 21, letterSpacing: -0.4, color: '#FFFFFF' }}>{p.name}</Text>
          <Text numberOfLines={1} style={{ fontFamily: fonts.hanken400, fontSize: 13, color: 'rgba(255,255,255,0.78)', marginTop: 3 }}>{meta}</Text>
          {rating && <Row gap={4} style={{ marginTop: 6 }}>
            <Text style={{ fontSize: 12, color: dark.amber }}>★</Text>
            <Text style={{ fontFamily: fonts.hanken700, fontSize: 13, color: dark.amber }}>{rating}</Text>
          </Row>}
        </View>
        {/* Same rule as the list card: no rate set is not a free coach, so
            say nothing rather than $0. */}
        {hasPrice && <View style={{ alignItems: 'flex-end' }}>
          <Text style={{ fontFamily: fonts.archivo800, fontSize: 22, color: dark.volt, fontVariant: ['tabular-nums'] }}>${p.price}</Text>
          <Text style={{ fontFamily: fonts.hanken400, fontSize: 11, color: 'rgba(255,255,255,0.62)' }}>per session</Text>
        </View>}
        {/* A partner has no rate; the list card shows their level in that
            place, and so does this one. */}
        {level && <Text numberOfLines={1} style={{ fontFamily: fonts.hanken700, fontSize: 13, color: 'rgba(255,255,255,0.85)' }}>{level}</Text>}
      </View>
    </Pressable>
  );
}

export function PersonCard({ p, distanceLabel, onPress }: { p: Person; distanceLabel?: string | null; onPress: () => void }) {
  const { c, t } = useTheme();
  return (
    <Card onPress={onPress} background={p.boosted ? alpha(c.amber, 0.09) : undefined} borderColor={p.boosted ? alpha(c.amber, 0.3) : undefined}>
      <Row style={{ padding: 14 }} gap={14}>
        <Avatar initials={initials(p.name)} avatarUrl={p.avatarUrl} size={54} radius={16} bg={p.boosted ? alpha(c.amber, 0.13) : undefined} />
        <View style={{ flex: 1 }}>
          <Text style={[t.name, { color: c.txt }]} numberOfLines={1}>{p.name}</Text>
          <Text style={[t.bodySm, { color: c.txt2, marginTop: 3 }]} numberOfLines={1}>{personMetaLabel(p, distanceLabel)}</Text>
          {p.reviews > 0 && <Row gap={3} style={{ marginTop: 4 }}>
            <Stars value={1} size={12} />
            <Text style={[t.labelSm, { color: c.amberText }]}>{p.rating.toFixed(1)} ({p.reviews})</Text>
          </Row>}
        </View>
        <View style={{ alignItems: 'flex-end', gap: 4 }}>
          {p.boosted && <MicroBadge label="BOOSTED" bg={alpha(c.amber, 0.2)} fg={c.amberText} />}
          {/* A coach who has not set a rate is not a free coach. `$0 per
              session` advertised exactly that, and it is the first thing a
              member reads on the card. Say nothing until there is something
              to say. */}
          {p.isCoach ? (
            Number(p.price) > 0 ? (
              <>
                <Text style={[t.price, { color: c.accent }]}>${p.price}</Text>
                <Text style={[t.caption, { color: c.txt3 }]}>per session</Text>
              </>
            ) : (
              <Text style={[t.caption, { color: c.txt3 }]}>Ask for a price</Text>
            )
          ) : <Text style={[t.labelSm, { color: c.txt2 }]}>{p.level}</Text>}
        </View>
      </Row>
    </Card>
  );
}
