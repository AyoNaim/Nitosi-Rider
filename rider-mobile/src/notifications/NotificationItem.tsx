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
import { NITOSI_COLORS, NITOSI_RADII, NITOSI_SPACING } from '../theme/tokens';
import type { NotificationRecord, NotificationVariant } from './types';

interface NotificationItemProps {
  item: NotificationRecord;
  reducedMotion: boolean;
  onDismiss: (id: string) => void;
}

interface VariantTheme {
  surfaceBg: string;
  borderColor: string;
  iconBg: string;
  iconColor: string;
  titleColor: string;
  messageColor: string;
  actionBg: string;
  actionTextColor: string;
  closeColor: string;
}

const VARIANT_THEMES: Record<NotificationVariant, VariantTheme> = {
  success: {
    surfaceBg: NITOSI_COLORS.white,
    borderColor: 'rgba(63, 98, 50, 0.28)',
    iconBg: NITOSI_COLORS.sageBg,
    iconColor: NITOSI_COLORS.sageDark,
    titleColor: NITOSI_COLORS.obsidian,
    messageColor: NITOSI_COLORS.charcoal,
    actionBg: NITOSI_COLORS.sageBg,
    actionTextColor: NITOSI_COLORS.sageDark,
    closeColor: NITOSI_COLORS.muted,
  },
  error: {
    surfaceBg: NITOSI_COLORS.white,
    borderColor: 'rgba(184, 51, 42, 0.34)',
    iconBg: NITOSI_COLORS.redBg,
    iconColor: NITOSI_COLORS.red,
    titleColor: NITOSI_COLORS.obsidian,
    messageColor: NITOSI_COLORS.charcoal,
    actionBg: NITOSI_COLORS.redBg,
    actionTextColor: NITOSI_COLORS.red,
    closeColor: NITOSI_COLORS.muted,
  },
  warning: {
    surfaceBg: NITOSI_COLORS.white,
    borderColor: 'rgba(196, 138, 45, 0.38)',
    iconBg: NITOSI_COLORS.amberBg,
    iconColor: '#8F5E10',
    titleColor: NITOSI_COLORS.obsidian,
    messageColor: NITOSI_COLORS.charcoal,
    actionBg: NITOSI_COLORS.amberBg,
    actionTextColor: '#7C510B',
    closeColor: NITOSI_COLORS.muted,
  },
  info: {
    surfaceBg: NITOSI_COLORS.white,
    borderColor: 'rgba(34, 34, 31, 0.16)',
    iconBg: NITOSI_COLORS.boneElevated,
    iconColor: NITOSI_COLORS.obsidian,
    titleColor: NITOSI_COLORS.obsidian,
    messageColor: NITOSI_COLORS.charcoal,
    actionBg: NITOSI_COLORS.boneElevated,
    actionTextColor: NITOSI_COLORS.obsidian,
    closeColor: NITOSI_COLORS.muted,
  },
};

function renderVariantIcon(variant: NotificationVariant, color: string) {
  switch (variant) {
    case 'success':
      return <CheckCircle2 size={17} color={color} strokeWidth={2.2} />;
    case 'error':
      return <AlertCircle size={17} color={color} strokeWidth={2.2} />;
    case 'warning':
      return <AlertTriangle size={17} color={color} strokeWidth={2.2} />;
    case 'info':
    default:
      return <Info size={17} color={color} strokeWidth={2.2} />;
  }
}

export const NotificationItem = React.memo(function NotificationItem({
  item,
  reducedMotion,
  onDismiss,
}: NotificationItemProps) {
  const theme = VARIANT_THEMES[item.variant];
  const opacity = useRef(new Animated.Value(0)).current;
  const translateY = useRef(new Animated.Value(reducedMotion ? 0 : -18)).current;
  const scale = useRef(new Animated.Value(reducedMotion ? 1 : 0.96)).current;
  const dismissingRef = useRef(false);

  useEffect(() => {
    const anim = Animated.parallel([
      Animated.timing(opacity, {
        toValue: 1,
        duration: reducedMotion ? 110 : 210,
        easing: Easing.out(Easing.cubic),
        useNativeDriver: true,
      }),
      Animated.spring(translateY, {
        toValue: 0,
        tension: 210,
        friction: 22,
        useNativeDriver: true,
      }),
      Animated.spring(scale, {
        toValue: 1,
        tension: 220,
        friction: 22,
        useNativeDriver: true,
      }),
    ]);
    anim.start();
    return () => {
      anim.stop();
    };
  }, [opacity, scale, translateY, reducedMotion]);

  const animateOutAndDismiss = useCallback(() => {
    if (dismissingRef.current) return;
    dismissingRef.current = true;
    Animated.parallel([
      Animated.timing(opacity, {
        toValue: 0,
        duration: reducedMotion ? 90 : 155,
        easing: Easing.in(Easing.cubic),
        useNativeDriver: true,
      }),
      Animated.timing(translateY, {
        toValue: reducedMotion ? 0 : -16,
        duration: reducedMotion ? 90 : 155,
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
          if (gesture.dy < -24 || gesture.vy < -0.45) {
            animateOutAndDismiss();
          } else {
            Animated.parallel([
              Animated.spring(translateY, { toValue: 0, useNativeDriver: true }),
              Animated.timing(opacity, { toValue: 1, duration: 130, useNativeDriver: true }),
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

  const showCloseButton = item.dismissible && (item.persistent || item.variant === 'error' || Boolean(item.action));

  return (
    <Animated.View
      {...panResponder.panHandlers}
      accessibilityRole="alert"
      accessibilityLiveRegion={item.variant === 'error' || item.variant === 'warning' ? 'assertive' : 'polite'}
      style={[
        styles.card,
        {
          backgroundColor: theme.surfaceBg,
          borderColor: theme.borderColor,
          opacity,
          transform: [{ translateY }, { scale }],
        },
      ]}
    >
      <View style={[styles.iconBadge, { backgroundColor: theme.iconBg }]}>
        {renderVariantIcon(item.variant, theme.iconColor)}
      </View>

      <View style={styles.bodyCol}>
        {item.title ? (
          <Text style={[styles.title, { color: theme.titleColor }]} numberOfLines={1}>
            {item.title}
          </Text>
        ) : null}
        <Text
          style={[
            styles.message,
            { color: theme.messageColor },
            !item.title && styles.messageStandalone,
          ]}
          numberOfLines={3}
        >
          {item.message}
        </Text>
      </View>

      {item.action ? (
        <TouchableOpacity
          onPress={handleActionPress}
          style={[styles.actionBtn, { backgroundColor: theme.actionBg }]}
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
          style={styles.closeBtn}
          hitSlop={{ top: 10, bottom: 10, left: 8, right: 10 }}
          accessibilityRole="button"
          accessibilityLabel="Dismiss notification"
        >
          <X size={15} color={theme.closeColor} strokeWidth={2.2} />
        </TouchableOpacity>
      ) : null}
    </Animated.View>
  );
});

const styles = StyleSheet.create({
  card: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: NITOSI_SPACING.sm + 2,
    borderWidth: 1,
    borderRadius: NITOSI_RADII.md + 2,
    paddingVertical: 11,
    paddingHorizontal: 13,
    ...Platform.select({
      ios: {
        shadowColor: '#141412',
        shadowOffset: { width: 0, height: 6 },
        shadowOpacity: 0.12,
        shadowRadius: 14,
      },
      android: {
        elevation: 9,
      },
      default: {
        shadowColor: '#141412',
        shadowOffset: { width: 0, height: 6 },
        shadowOpacity: 0.12,
        shadowRadius: 14,
      },
    }),
  },
  iconBadge: {
    width: 30,
    height: 30,
    borderRadius: 9,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  bodyCol: {
    flex: 1,
    minWidth: 0,
  },
  title: {
    fontSize: 13.5,
    fontWeight: '700',
    lineHeight: 18,
    marginBottom: 1,
    letterSpacing: -0.1,
  },
  message: {
    fontSize: 13,
    fontWeight: '500',
    lineHeight: 18,
  },
  messageStandalone: {
    fontWeight: '600',
    color: NITOSI_COLORS.obsidian,
  },
  actionBtn: {
    minHeight: 32,
    paddingHorizontal: 11,
    paddingVertical: 6,
    borderRadius: NITOSI_RADII.sm,
    justifyContent: 'center',
    alignItems: 'center',
    flexShrink: 0,
  },
  actionText: {
    fontSize: 12.5,
    fontWeight: '700',
  },
  closeBtn: {
    width: 28,
    height: 28,
    borderRadius: 8,
    justifyContent: 'center',
    alignItems: 'center',
    flexShrink: 0,
  },
});
