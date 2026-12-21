import React, { useEffect, useRef, useState } from 'react';
import { Animated, Pressable, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useStore } from '../state/store';
import { columnWidth, motion, useTheme } from '../theme';
import { column, OUT, useReduceMotion } from './shell';
import { Icon, Row } from './ui';

// Every store write records failures in `writeError`, but nothing rendered it —
// a failed booking or checkout looked like a dead button. This surfaces it.
// It stays until it is tapped or the next write starts: six seconds was not
// enough to find it, let alone read it.
export function ErrorBanner() {
  const { c, t } = useTheme();
  const insets = useSafeAreaInsets();
  const error = useStore((s) => s.writeError);
  const setKey = useStore((s) => s.set);
  const reduce = useReduceMotion();
  const anim = useRef(new Animated.Value(0)).current;
  // Kept while it fades: the store has already forgotten it.
  const [shown, setShown] = useState(error);
  if (error && error !== shown) setShown(error);

  useEffect(() => {
    const run = Animated.timing(anim, {
      toValue: error ? 1 : 0,
      duration: error ? motion.bannerIn : motion.bannerOut,
      easing: OUT,
      useNativeDriver: true,
    });
    run.start(({ finished }) => { if (finished && !error) setShown(null); });
    return () => run.stop();
  }, [error, anim]);

  if (!shown) return null;

  return (
    <View
      pointerEvents={error ? 'box-none' : 'none'}
      // Docked under the header rather than above the tab bar: overlays with
      // a sticky total/CTA footer (booking, checkout) drew straight over it.
      style={{ position: 'absolute', left: 0, right: 0, top: insets.top + 72 }}
    >
      <Animated.View
        style={[column(columnWidth.form), {
          paddingHorizontal: 14,
          opacity: anim,
          transform: reduce ? [] : [{ translateY: anim.interpolate({ inputRange: [0, 1], outputRange: [-16, 0] }) }],
        }]}
      >
        <Pressable
          onPress={() => setKey('writeError', null)}
          accessibilityRole="alert"
          accessibilityLabel={`Error: ${friendly(shown)} Tap to dismiss.`}
          style={{
            backgroundColor: c.surface,
            borderColor: c.danger,
            borderWidth: 1,
            borderRadius: 14,
            paddingHorizontal: 14,
            paddingVertical: 12,
          }}
        >
          <Row gap={10}>
            <Icon name="alert-circle" size={17} color={c.danger} />
            <Text style={[t.bodySm, { color: c.txt, flex: 1 }]} numberOfLines={3}>
              {friendly(shown)}
            </Text>
            <Icon name="x" size={15} color={c.txt3} />
          </Row>
        </Pressable>
      </Animated.View>
    </View>
  );
}

// Raw Postgres/PostgREST text is not user-facing copy; translate the ones we
// actually raise and fall back to a generic line.
function friendly(raw: string) {
  const m = raw.toLowerCase();
  if (m.includes('not authorized to manage')) return "You don't have permission to manage this community.";
  if (m.includes('join this community')) return 'Join this community before suggesting events.';
  if (m.includes('signed-in app user required')) return 'Sign in to continue.';
  if (m.includes('invalid input syntax for type uuid')) return 'That item is not available in the live app.';
  if (m.includes('must keep at least one owner')) return 'You own this community, so you cannot leave it. You can delete it in Community settings.';
  if (m.includes('already handled')) return 'That suggestion was already reviewed.';
  if (m.includes('network') || m.includes('fetch')) return 'Network problem — check your connection and try again.';
  return raw.length > 140 ? 'Something went wrong. Please try again.' : raw;
}
