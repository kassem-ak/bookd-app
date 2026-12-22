import React, { ReactNode, useEffect, useRef, useState } from 'react';
import {
  Animated, NativeScrollEvent, NativeSyntheticEvent, Platform, Pressable, ScrollView, StyleSheet, Text, View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useBackPresses } from '../navigation/back';
import { Frame, subjectOf } from '../state/overlayStack';
import { FrameContext, useStore } from '../state/store';
import { columnWidth, motion, spacing, useTheme } from '../theme';
import { column, KeyboardSafe, OUT, useReduceMotion } from './shell';
import { Button, ConfirmSheet, Icon } from './ui';

// One screen of the overlay stack: its background, its column on a wide window,
// its keyboard, and its motion. The screen inside only lays out its content.
//
// A screen slides up 14px and fades in. Going back, the one underneath is
// simply there and this one drops away over it, so back never looks like
// opening something.
export type FramePlace = 'top' | 'under' | 'pop' | 'replace';

export function OverlayFrame({ frameKey, covered, place, hidden, onEntered, onLeft, children }: {
  frameKey: number;
  /** What this screen is about, once it is no longer the top one. */
  covered: Frame | null;
  place: FramePlace;
  /** Nothing of it can be seen: the screen over it has finished arriving. */
  hidden: boolean;
  onEntered: (key: number) => void;
  onLeft: (key: number) => void;
  children: ReactNode;
}) {
  const { c } = useTheme();
  const reduce = useReduceMotion();
  // One that starts out covered was restored, not opened: it is already there.
  const opacity = useRef(new Animated.Value(covered ? 1 : 0)).current;
  const drop = useRef(new Animated.Value(covered || reduce ? 0 : motion.overlayTravel)).current;
  const done = useRef({ onEntered, onLeft });
  done.current = { onEntered, onLeft };
  const leaving = place === 'pop';

  useEffect(() => {
    const move = (value: Animated.Value, toValue: number, duration: number) =>
      Animated.timing(value, { toValue, duration, easing: OUT, useNativeDriver: true });
    const duration = reduce ? motion.reduced : leaving ? motion.overlayOut : motion.overlayIn;
    const run = Animated.parallel([
      move(opacity, leaving ? 0 : 1, duration),
      move(drop, leaving && !reduce ? motion.overlayDrop : 0, duration),
    ]);
    run.start(({ finished }) => {
      if (!finished) return;
      if (leaving) done.current.onLeft(frameKey); else done.current.onEntered(frameKey);
    });
    return () => run.stop();
  }, [leaving, reduce, opacity, drop, frameKey]);

  const context = React.useMemo(() => ({ key: frameKey, covered }), [frameKey, covered]);
  const top = place === 'top';
  return (
    <Animated.View
      aria-hidden={!top}
      accessibilityElementsHidden={!top}
      importantForAccessibility={top ? 'auto' : 'no-hide-descendants'}
      pointerEvents={top ? 'auto' : 'none'}
      style={[
        StyleSheet.absoluteFill,
        { backgroundColor: c.bg, opacity, transform: [{ translateY: drop }] },
        hidden && OUT_OF_REACH,
      ]}
    >
      <KeyboardSafe style={column(columnWidth.form)}>
        <FrameContext.Provider value={context}>{children}</FrameContext.Provider>
      </KeyboardSafe>
    </Animated.View>
  );
}

/** A covered page keeps its place and its scroll, but a keyboard user must not
 *  be able to tab into it. Only the web has that problem. */
export const OUT_OF_REACH = Platform.OS === 'web' ? ({ visibility: 'hidden' } as object) : null;

// A full screen: header, a page that scrolls, and an optional bar under it.
export function OverlayScaffold({
  header,
  children,
  bottomBar,
  stickToEnd = false,
  endKey,
}: {
  header: ReactNode;
  children: ReactNode;
  bottomBar?: ReactNode;
  /** For a conversation: opens at the newest line and follows new ones, unless
   *  the reader has scrolled up to read older ones. */
  stickToEnd?: boolean;
  /** Changing this goes to the end wherever the reader is. For their own
   *  message: the count of what they have sent will do. */
  endKey?: string | number;
}) {
  const { c } = useTheme();
  const insets = useSafeAreaInsets();
  const scroller = useRef<ScrollView>(null);
  const atEnd = useRef(true);
  const toEnd = () => { if (stickToEnd && atEnd.current) scroller.current?.scrollToEnd({ animated: false }); };
  const sent = useRef(endKey);
  if (sent.current !== endKey) { sent.current = endKey; atEnd.current = true; }
  return (
    <View style={[StyleSheet.absoluteFill, { backgroundColor: c.bg }]}>
      <View style={{ paddingTop: insets.top }}>{header}</View>
      <ScrollView
        ref={scroller}
        style={{ flex: 1 }}
        contentContainerStyle={{ paddingBottom: insets.bottom + 22 }}
        keyboardShouldPersistTaps="handled"
        // Brings the field being typed in above the keyboard. Not in a
        // conversation, which already sits at its end.
        automaticallyAdjustKeyboardInsets={!stickToEnd}
        onContentSizeChange={toEnd}
        onLayout={toEnd}
        scrollEventThrottle={32}
        onScroll={stickToEnd ? (event: NativeSyntheticEvent<NativeScrollEvent>) => {
          const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent;
          atEnd.current = contentSize.height - contentOffset.y - layoutMeasurement.height < 80;
        } : undefined}
      >
        {children}
      </ScrollView>
      {bottomBar ? <View style={{ paddingBottom: insets.bottom }}>{bottomBar}</View> : null}
    </View>
  );
}

export function OverlayHeader({
  title,
  onBack,
  subtitle,
  trailing,
  dirty = false,
}: {
  title: string;
  onBack: () => void;
  subtitle?: string;
  trailing?: ReactNode;
  /** Something here is typed or changed and not saved: ask before leaving. */
  dirty?: boolean;
}) {
  const { c, t } = useTheme();
  const [asking, setAsking] = useState(false);
  const back = () => { if (dirty) setAsking(true); else onBack(); };
  useBackPresses(back);
  return (
    // The gutter has to be the body's, not its own: every overlay pads its
    // content to `spacing.screen`, so a narrower header left the chevron and
    // title hanging left of everything beneath them.
    <View style={{ flexDirection: 'row', alignItems: 'center', paddingHorizontal: spacing.screen, paddingVertical: 12 }}>
      <Pressable
        onPress={back}
        accessibilityRole="button"
        accessibilityLabel="Go back"
        style={({ pressed }) => ({ width: 44, height: 44, borderRadius: 14, backgroundColor: c.surface, borderColor: c.line, borderWidth: 1, alignItems: 'center', justifyContent: 'center', opacity: pressed ? 0.85 : 1 })}
      >
        <Icon name="chevron-left" size={22} color={c.txt2} />
      </Pressable>
      <View style={{ width: 12 }} />
      <View style={{ flex: 1 }}>
        <Text accessibilityRole="header" style={[t.overlayTitle, { color: c.txt }]}>{title}</Text>
        {subtitle ? <Text style={[t.caption, { color: c.txt3 }]}>{subtitle}</Text> : null}
      </View>
      {trailing}
      <ConfirmSheet
        visible={asking}
        title="Discard changes?"
        body="What you changed here is not saved yet."
        confirmLabel="Discard"
        cancelLabel="Keep editing"
        onConfirm={() => { setAsking(false); onBack(); }}
        onCancel={() => setAsking(false)}
      />
    </View>
  );
}

// Shown when an overlay's subject (coach, shop, community, event) is not in the
// fetched data. Before the release pass these overlays silently fell back to an
// invented sample row, so a user could open — and pay for — someone who does not
// exist. An honest dead end is the correct answer instead.
//
// Not in the data is not the same as gone. After a refresh or a shared link this
// screen is up before the lists are, so it says it is loading until they answer.
export function MissingSubject({
  title,
  message,
  onBack,
  onRetry,
}: {
  title: string;
  message: string;
  onBack: () => void;
  /** Offers "Try again": for a read that failed, not for something gone. */
  onRetry?: () => void;
}) {
  const { c, t } = useTheme();
  const known = useStore((s) => {
    switch (subjectOf(s.overlay)) {
      case 'openId': return s.personById(s.openId) ? 'missing' : s.lookups[s.openId] ?? 'busy';
      case 'communityId': return s.communityById(s.communityId) || s.loaded.communities ? 'missing' : 'busy';
      case 'eventId': return s.loaded.events || s.allEvents().some((event) => event.id === s.eventId) ? 'missing' : 'busy';
      default: return 'missing';
    }
  });
  const personId = useStore((s) => s.openId);
  const lookUpPerson = useStore((s) => s.lookUpPerson);
  const retry = onRetry ?? (known === 'failed' ? () => void lookUpPerson(personId) : undefined);
  return (
    <OverlayScaffold header={<OverlayHeader title={title} onBack={onBack} />}>
      <View style={{ paddingHorizontal: 18 }}>
        <Text accessibilityRole="text" accessibilityLiveRegion="polite" style={[t.bodySm, { color: c.txt3, marginTop: 18 }]}>
          {known === 'busy' ? 'Loading…' : known === 'failed' ? 'This could not load. Check your connection.' : message}
        </Text>
        {retry ? <Button label="Try again" icon="refresh-cw" onPress={retry} style={{ marginTop: 14 }} /> : null}
      </View>
    </OverlayScaffold>
  );
}
