import React, { ReactNode, createContext, useContext } from 'react';
import { Pressable, ScrollView, Text, View, useWindowDimensions } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTheme } from '../theme';
import { SlideUp } from './shell';
import { Icon } from './ui';

/** Whether the sheet is open or on its way down, from the SheetRouter: the
 *  store has already closed it by the time it has to animate away. */
export const SheetPresence = createContext<{ open: boolean; onClosed?: () => void }>({ open: true });

// Bottom-sheet presentation layer — the second of the prototype's two layers.
// Distinct from OverlayScaffold: a sheet docks to the bottom over a scrim, is
// content-sized rather than full-screen, and dismisses when the scrim is tapped.
export function Sheet({
  title,
  onClose,
  children,
  footer,
  subtitle,
  maxHeightRatio = 0.85,
}: {
  title: string;
  onClose: () => void;
  children?: ReactNode;
  footer?: ReactNode;
  /** Optional supporting line under the title (prototype `sheet.sub`). */
  subtitle?: string;
  /** Fraction of screen height the sheet may grow to. Default 0.85. */
  maxHeightRatio?: number;
}) {
  const { c, t } = useTheme();
  const insets = useSafeAreaInsets();
  const { height: screenH } = useWindowDimensions();
  const { open, onClosed } = useContext(SheetPresence);

  return (
    <SlideUp open={open} onClose={onClose} onClosed={onClosed} label={title}
      style={{ maxHeight: screenH * maxHeightRatio, paddingTop: 20, paddingHorizontal: 18, paddingBottom: insets.bottom + 20 }}>
      <View style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 12, marginBottom: 16 }}>
        <View style={{ flex: 1 }}>
          <Text style={[t.overlayTitle, { color: c.txt }]}>{title}</Text>
          {subtitle ? (
            <Text style={[t.bodySm, { color: c.txt2, marginTop: 3, fontSize: 12.5 }]}>{subtitle}</Text>
          ) : null}
        </View>
        {/* The target is 44 even though the tile drawn is 34: react-native-web
            ignores hitSlop. */}
        <Pressable
          onPress={onClose}
          accessibilityRole="button"
          accessibilityLabel="Close"
          style={{ width: 44, height: 44, margin: -5, alignItems: 'center', justifyContent: 'center' }}
        >
          <View
            style={{
              width: 34,
              height: 34,
              borderRadius: 11,
              backgroundColor: c.surface,
              borderColor: c.line,
              borderWidth: 1,
              alignItems: 'center',
              justifyContent: 'center',
            }}
          >
            <Icon name="x" size={16} color={c.txt2} />
          </View>
        </Pressable>
      </View>

      {children ? (
        <ScrollView
          style={{ flexGrow: 0 }}
          contentContainerStyle={{ paddingBottom: footer ? 16 : 0 }}
          keyboardShouldPersistTaps="handled"
          automaticallyAdjustKeyboardInsets
          showsVerticalScrollIndicator={false}
        >
          {children}
        </ScrollView>
      ) : null}

      {footer}
    </SlideUp>
  );
}
