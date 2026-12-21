import React, { ReactNode, useEffect, useRef, useState } from 'react';
import {
  AccessibilityInfo, Animated, Easing, Keyboard, Platform, Pressable, StyleProp, StyleSheet, View, ViewStyle,
} from 'react-native';
import { SafeAreaInsetsContext, useSafeAreaInsets } from 'react-native-safe-area-context';
import { columnWidth, motion, useTheme } from '../theme';

// What every screen and sheet is built on: how wide it gets, how it moves, and
// how it keeps clear of the keyboard.

/** Centred, and no wider than `max`: a phone layout stretched across a desktop
 *  window is unreadable. The page background fills the rest. */
export const column = (max: number): ViewStyle => ({ width: '100%', maxWidth: max, alignSelf: 'center' });

/** Starts and ends quickly and settles softly: anything that appears. */
export const OUT = Easing.bezier(0.23, 1, 0.32, 1);
/** The curve a phone's own sheets slide on. */
const SHEET = Easing.bezier(0.32, 0.72, 0, 1);

// ---- Reduce motion ----
// Asked once per launch and kept: an animation that starts when a screen mounts
// has to know on its first frame. Until the answer is in, nothing moves.
let reduceMotion: boolean | null = null;
export function useReduceMotion() {
  const [reduce, setReduce] = useState(reduceMotion ?? true);
  useEffect(() => {
    let active = true;
    const learn = (on: boolean) => { reduceMotion = on; if (active) setReduce(on); };
    if (reduceMotion === null) AccessibilityInfo.isReduceMotionEnabled().then(learn).catch(() => learn(false));
    const sub = AccessibilityInfo.addEventListener('reduceMotionChanged', learn);
    return () => { active = false; sub?.remove(); };
  }, []);
  return reduce;
}

// ---- Keyboard ----
/** Lifts what is inside it clear of the keyboard.
 *
 *  iOS never resizes a window for the keyboard. Android does or does not,
 *  depending on the version and on edge-to-edge. So this measures how much of
 *  itself the keyboard covers rather than assuming: where the window was
 *  already resized that is nothing, and nothing moves. The browser handles its
 *  own keyboard. */
export function KeyboardSafe({ children, style }: { children: ReactNode; style?: StyleProp<ViewStyle> }) {
  const insets = useSafeAreaInsets();
  const box = useRef<View>(null);
  const keyboardTop = useRef<number | null>(null);
  const [open, setOpen] = useState(false);
  const [lift, setLift] = useState(0);

  const measure = () => {
    if (keyboardTop.current === null) return;
    box.current?.measureInWindow((_x, y, _width, height) => {
      if (keyboardTop.current !== null) setLift(Math.max(0, Math.round(y + height - keyboardTop.current)));
    });
  };
  useEffect(() => {
    if (Platform.OS === 'web') return;
    const ios = Platform.OS === 'ios';
    const shown = Keyboard.addListener(ios ? 'keyboardWillShow' : 'keyboardDidShow', (event) => {
      if (ios) Keyboard.scheduleLayoutAnimation(event);
      keyboardTop.current = event.endCoordinates.screenY;
      setOpen(true);
      measure();
    });
    const hidden = Keyboard.addListener(ios ? 'keyboardWillHide' : 'keyboardDidHide', (event) => {
      if (ios) Keyboard.scheduleLayoutAnimation(event);
      keyboardTop.current = null;
      setOpen(false);
      setLift(0);
    });
    return () => { shown.remove(); hidden.remove(); };
  }, []);

  return (
    // Measured again on layout: a window that does resize does it a moment
    // after the keyboard event.
    <View ref={box} collapsable={false} onLayout={measure} pointerEvents="box-none" style={[{ flex: 1 }, style]}>
      {/* The space kept for the home indicator is under the keyboard now. */}
      <SafeAreaInsetsContext.Provider value={open ? { ...insets, bottom: 0 } : insets}>
        {/* A margin and not padding: the screens inside are absolutely placed. */}
        <View pointerEvents="box-none" style={{ flex: 1, marginBottom: lift }}>{children}</View>
      </SafeAreaInsetsContext.Provider>
    </View>
  );
}

// ---- The sheet every sheet is ----
/** A scrim that fades and a panel that slides up over it, and the way back
 *  down. Keep it mounted until `onClosed`, or the way down never shows. */
export function SlideUp({ open, onClose, onClosed, label, style, children }: {
  open: boolean;
  onClose: () => void;
  onClosed?: () => void;
  /** What is being closed, for a screen reader on the scrim. */
  label: string;
  style?: StyleProp<ViewStyle>;
  children: ReactNode;
}) {
  const { c } = useTheme();
  const reduce = useReduceMotion();
  const anim = useRef(new Animated.Value(0)).current;
  const [height, setHeight] = useState(0);
  const measured = height > 0;
  const closed = useRef(onClosed);
  closed.current = onClosed;

  useEffect(() => {
    // The panel starts below the edge by its own height, so it has to be
    // measured first. One closed before that was never seen.
    if (!measured) { if (!open) closed.current?.(); return; }
    const run = Animated.timing(anim, {
      toValue: open ? 1 : 0,
      duration: reduce ? motion.reduced : open ? motion.sheetIn : motion.sheetOut,
      easing: SHEET,
      useNativeDriver: true,
    });
    run.start(({ finished }) => { if (finished && !open) closed.current?.(); });
    return () => run.stop();
  }, [open, measured, reduce, anim]);

  return (
    <View style={StyleSheet.absoluteFill} pointerEvents={open ? 'auto' : 'none'}>
      <Animated.View style={[StyleSheet.absoluteFill, { opacity: anim }]}>
        <Pressable onPress={onClose} accessibilityRole="button" accessibilityLabel={`Close ${label}`}
          style={{ flex: 1, backgroundColor: c.scrim }} />
      </Animated.View>
      <KeyboardSafe>
        <View pointerEvents="box-none" style={{ flex: 1, justifyContent: 'flex-end' }}>
          <Animated.View
            accessibilityViewIsModal role="dialog" aria-modal aria-label={label}
            onLayout={(event) => setHeight(event.nativeEvent.layout.height)}
            style={[
              column(columnWidth.form),
              {
                backgroundColor: c.bg, borderTopLeftRadius: 24, borderTopRightRadius: 24,
                borderTopWidth: 1, borderColor: c.line, overflow: 'hidden',
              },
              style,
              reduce
                ? { opacity: anim }
                : {
                  opacity: measured ? 1 : 0,
                  transform: [{ translateY: anim.interpolate({ inputRange: [0, 1], outputRange: [height, 0] }) }],
                },
            ]}
          >
            {children}
          </Animated.View>
        </View>
      </KeyboardSafe>
    </View>
  );
}
