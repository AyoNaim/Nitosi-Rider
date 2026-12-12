import React, { useCallback, useEffect, useMemo, useRef } from 'react';
import {
  Animated,
  Easing,
  PanResponder,
  Platform,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { AlertCircle, AlertTriangle, CheckCircle2, Info, X } from 'lucide-react-native';
import {
  NITOSI_COLORS,
  NITOSI_FONTS,
  NITOSI_RADII,
  NITOSI_SHADOWS,
} from '../theme/tokens';
import type { NotificationRecord, NotificationVariant } from './types';

interface NotificationItemProps {
  item: NotificationRecord;
  reducedMotion: boolean;
  onDismiss: (id: string) => void;
}

interface VariantTheme {
  surfaceBg: string;
  borderColor: string;
  iconColor: string;
  titleColor: string;
  messageColor: string;
  actionBg: string;
  actionBorder: string;
  actionTextColor: string;
  closeColor: string;
}

const VARIANT_THEMES: Record<NotificationVariant, VariantTheme> = {
  success: {
    surfaceBg: NITOSI_COLORS.white,
    borderColor: 'rgba(54, 88, 42, 0.24)',
    iconColor: NITOSI_COLORS.sageDark,
    titleColor: NITOSI_COLORS.obsidian,
    messageColor: NITOSI_COLORS.obsidian,
    actionBg: NITOSI_COLORS.sageBg,
    actionBorder: 'rgba(54, 88, 42, 0.24)',
    actionTextColor: NITOSI_COLORS.sageDark,
    closeColor: NITOSI_COLORS.muted,
  },
  error: {
    surfaceBg: NITOSI_COLORS.white,
    borderColor: 'rgba(184, 51, 42, 0.34)',
    iconColor: NITOSI_COLORS.red,
    titleColor: NITOSI_COLORS.obsidian,
    messageColor: NITOSI_COLORS.obsidian,
    actionBg: NITOSI_COLORS.redBg,
    actionBorder: 'rgba(184, 51, 42, 0.28)',
    actionTextColor: NITOSI_COLORS.red,
    closeColor: NITOSI_COLORS.muted,
  },
  warning: {
    surfaceBg: NITOSI_COLORS.white,
    borderColor: 'rgba(135, 87, 12, 0.30)',
    iconColor: NITOSI_COLORS.amberDark,
    titleColor: NITOSI_COLORS.obsidian,
    messageColor: NITOSI_COLORS.obsidian,
    actionBg: NITOSI_COLORS.amberBg,
    actionBorder: 'rgba(135, 87, 12, 0.28)',
    actionTextColor: NITOSI_COLORS.amberDark,
    closeColor: NITOSI_COLORS.muted,
  },
  info: {
    surfaceBg: NITOSI_COLORS.white,
    borderColor: NITOSI_COLORS.borderStrong,
    iconColor: NITOSI_COLORS.obsidian,
    titleColor: NITOSI_COLORS.obsidian,
    messageColor: NITOSI_COLORS.charcoal,
    actionBg: NITOSI_COLORS.boneElevated,
    actionBorder: NITOSI_COLORS.borderStrong,
    actionTextColor: NITOSI_COLORS.obsidian,
    closeColor: NITOSI_COLORS.muted,
  },
  loading: {
    surfaceBg: NITOSI_COLORS.boneElevated,
    borderColor: NITOSI_COLORS.borderStrong,
    iconColor: NITOSI_COLORS.terracottaDark,
    titleColor: NITOSI_COLORS.obsidian,
    messageColor: NITOSI_COLORS.obsidian,
    actionBg: NITOSI_COLORS.white,
    actionBorder: NITOSI_COLORS.borderStrong,
    actionTextColor: NITOSI_COLORS.obsidian,
    closeColor: NITOSI_COLORS.muted,
  },
};

function CornerSpinner({ color, reducedMotion }: { color: string; reducedMotion: boolean }) {
  const spin = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    if (reducedMotion) return;
    spin.setValue(0);
    const loop = Animated.loop(
      Animated.timing(spin, {
        toValue: 1,
        duration: 850,
        easing: Easing.linear,
        useNativeDriver: true,
      }),
    );
    loop.start();
    return () => {
      loop.stop();
    };
  }, [reducedMotion, spin]);

  const rotate = spin.interpolate({
    inputRange: [0, 1],
    outputRange: ['0deg', '360deg'],
  });

  return (
    <Animated.View
      style={[
        styles.cornerSpinner,
        {
          borderColor: 'rgba(34, 34, 31, 0.14)',
          borderTopColor: color,
          transform: reducedMotion ? [] : [{ rotate }],
        },
      ]}
    />
  );
}

function renderVariantIcon(variant: NotificationVariant, color: string, reducedMotion: boolean) {
  switch (variant) {
    case 'success':
      return <CheckCircle2 size={16} color={color} strokeWidth={2.1} />;
    case 'error':
      return <AlertCircle size={16} color={color} strokeWidth={2.1} />;
    case 'warning':
      return <AlertTriangle size={16} color={color} strokeWidth={2.1} />;
    case 'loading':
      return <CornerSpinner color={color} reducedMotion={reducedMotion} />;
    case 'info':
    default:
      return <Info size={16} color={color} strokeWidth={2.1} />;
  }
}

export const NotificationItem = React.memo(function NotificationItem({
  item,
  reducedMotion,
  onDismiss,
}: NotificationItemProps) {
  const theme = VARIANT_THEMES[item.variant];
  const opacity = useRef(new Animated.Value(0)).current;
  const translateY = useRef(new Animated.Value(reducedMotion ? 0 : -16)).current;
  const scale = useRef(new Animated.Value(reducedMotion ? 1 : 0.97)).current;
  const iconPop = useRef(new Animated.Value(1)).current;
  const prevVariantRef = useRef<NotificationVariant>(item.variant);
  const dismissingRef = useRef(false);

  useEffect(() => {
    const anim = Animated.parallel([
      Animated.timing(opacity, {
        toValue: 1,
        duration: reducedMotion ? 100 : 190,
        easing: Easing.out(Easing.cubic),
        useNativeDriver: true,
      }),
      Animated.spring(translateY, {
        toValue: 0,
        tension: 230,
        friction: 24,
        useNativeDriver: true,
      }),
      Animated.spring(scale, {
        toValue: 1,
        tension: 230,
        friction: 24,
        useNativeDriver: true,
      }),
    ]);
    anim.start();
    return () => {
      anim.stop();
    };
  }, [opacity, scale, translateY, reducedMotion]);

  useEffect(() => {
    if (prevVariantRef.current !== item.variant) {
      prevVariantRef.current = item.variant;
      if (!reducedMotion) {
        iconPop.setValue(0.76);
        Animated.spring(iconPop, {
          toValue: 1,
          tension: 260,
          friction: 18,
          useNativeDriver: true,
        }).start();
      }
    }
  }, [iconPop, item.variant, reducedMotion]);

  const animateOutAndDismiss = useCallback(() => {
    if (dismissingRef.current) return;
    dismissingRef.current = true;
    Animated.parallel([
      Animated.timing(opacity, {
        toValue: 0,
        duration: reducedMotion ? 85 : 135,
        easing: Easing.in(Easing.cubic),
        useNativeDriver: true,
      }),
      Animated.timing(translateY, {
        toValue: reducedMotion ? 0 : -12,
        duration: reducedMotion ? 85 : 135,
        easing: Easing.in(Easing.cubic),
        useNativeDriver: true,
      }),
    ]).start(() => {
      onDismiss(item.id);
    });
  }, [item.id, onDismiss, opacity, reducedMotion, translateY]);

  const panResponder = useMemo(
    () =>
      PanResponder.create({
        onMoveShouldSetPanResponder: (_, gesture) =>
          item.dismissible && gesture.dy < -6 && Math.abs(gesture.dy) > Math.abs(gesture.dx),
        onPanResponderMove: (_, gesture) => {
          if (gesture.dy < 0) {
            translateY.setValue(gesture.dy * 0.85);
            opacity.setValue(Math.max(0.35, 1 + gesture.dy / 90));
          }
        },
        onPanResponderRelease: (_, gesture) => {
          if (gesture.dy < -22 || gesture.vy < -0.45) {
            animateOutAndDismiss();
          } else {
            Animated.parallel([
              Animated.spring(translateY, { toValue: 0, useNativeDriver: true }),
              Animated.timing(opacity, { toValue: 1, duration: 120, useNativeDriver: true }),
            ]).start();
          }
        },
      }),
    [animateOutAndDismiss, item.dismissible, opacity, translateY],
  );

  const handleActionPress = () => {
    const action = item.action;
    if (!action) return;
    if (action.closeOnPress !== false) {
      animateOutAndDismiss();
    }
    Promise.resolve(action.onPress()).catch(() => {});
  };

  const showCloseButton =
    item.dismissible &&
    (item.variant === 'error' || item.variant === 'warning' || item.persistent || Boolean(item.action));

  return (
    <Animated.View
      {...panResponder.panHandlers}
      accessibilityRole="alert"
      accessibilityLiveRegion={
        item.variant === 'error' || item.variant === 'warning' ? 'assertive' : 'polite'
      }
      style={[
        styles.card,
        NITOSI_SHADOWS.floating,
        {
          backgroundColor: theme.surfaceBg,
          borderColor: theme.borderColor,
          opacity,
          transform: [{ translateY }, { scale }],
        },
      ]}
    >
      <Animated.View
        style={[
          styles.iconSlot,
          item.variant === 'loading' && styles.iconSlotCorner,
          { transform: [{ scale: iconPop }] },
        ]}
      >
        {renderVariantIcon(item.variant, theme.iconColor, reducedMotion)}
      </Animated.View>

      <View style={styles.bodyCol}>
        {item.title ? (
          <Text style={[styles.title, { color: theme.titleColor }]} numberOfLines={2}>
            {item.title}
          </Text>
        ) : null}
        <Text
          style={[
            styles.message,
            { color: theme.messageColor },
            !item.title && styles.messageStandalone,
          ]}
          numberOfLines={5}
        >
          {item.message}
        </Text>
      </View>

      {item.action ? (
        <TouchableOpacity
          onPress={handleActionPress}
          activeOpacity={0.8}
          style={[
            styles.actionBtn,
            {
              backgroundColor: theme.actionBg,
              borderColor: theme.actionBorder,
            },
          ]}
          hitSlop={{ top: 8, bottom: 8, left: 6, right: 6 }}
          accessibilityRole="button"
          accessibilityLabel={item.action.label}
        >
          <Text style={[styles.actionText, { color: theme.actionTextColor }]}>
            {item.action.label}
          </Text>
        </TouchableOpacity>
      ) : null}

      {showCloseButton ? (
        <TouchableOpacity
          onPress={animateOutAndDismiss}
          activeOpacity={0.7}
          style={styles.closeBtn}
          hitSlop={{ top: 10, bottom: 10, left: 8, right: 8 }}
          accessibilityRole="button"
          accessibilityLabel="Dismiss notification"
        >
          <X size={14} color={theme.closeColor} strokeWidth={2.1} />
        </TouchableOpacity>
      ) : null}
    </Animated.View>
  );
});

const ANDROID_TEXT_BASE = Platform.OS === 'android' ? { includeFontPadding: false } : {};

const styles = StyleSheet.create({
  card: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'center',
    maxWidth: '100%',
    gap: 10,
    borderWidth: 1,
    borderRadius: NITOSI_RADII.md + 2,
    paddingVertical: 10,
    paddingHorizontal: 13,
  },
  iconSlot: {
    width: 18,
    height: 18,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  iconSlotCorner: {
    alignSelf: 'flex-start',
    marginTop: 2,
  },
  cornerSpinner: {
    width: 14,
    height: 14,
    borderRadius: 7,
    borderWidth: 2,
  },
  bodyCol: {
    flexShrink: 1,
    minWidth: 0,
  },
  title: {
    ...ANDROID_TEXT_BASE,
    fontFamily: NITOSI_FONTS.medium,
    fontSize: 13.5,
    fontWeight: '600',
    lineHeight: 18,
    marginBottom: 1,
  },
  message: {
    ...ANDROID_TEXT_BASE,
    fontFamily: NITOSI_FONTS.regular,
    fontSize: 13.5,
    fontWeight: '500',
    lineHeight: 18,
  },
  messageStandalone: {
    fontFamily: NITOSI_FONTS.medium,
    fontWeight: '600',
  },
  actionBtn: {
    minHeight: 32,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: NITOSI_RADII.sm,
    borderWidth: 1,
    justifyContent: 'center',
    alignItems: 'center',
    flexShrink: 0,
  },
  actionText: {
    ...ANDROID_TEXT_BASE,
    fontFamily: NITOSI_FONTS.medium,
    fontSize: 12.5,
    fontWeight: '600',
  },
  closeBtn: {
    width: 26,
    height: 26,
    borderRadius: 6,
    justifyContent: 'center',
    alignItems: 'center',
    flexShrink: 0,
    marginLeft: 2,
  },
});
