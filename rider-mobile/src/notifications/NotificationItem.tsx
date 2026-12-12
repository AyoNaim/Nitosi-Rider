import React, { useCallback, useEffect, useMemo, useRef } from 'react';
import {
  ActivityIndicator,
  Animated,
  Easing,
  PanResponder,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { AlertCircle, AlertTriangle, CheckCircle2, Info, X } from 'lucide-react-native';
import {
  NITOSI_COLORS,
  NITOSI_RADII,
  NITOSI_SHADOWS,
  NITOSI_SPACING,
  NITOSI_TYPOGRAPHY,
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
  iconBg: string;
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
    borderColor: 'rgba(63, 98, 50, 0.24)',
    iconBg: NITOSI_COLORS.sageBg,
    iconColor: NITOSI_COLORS.sageDark,
    titleColor: NITOSI_COLORS.obsidian,
    messageColor: NITOSI_COLORS.charcoal,
    actionBg: NITOSI_COLORS.sageBg,
    actionBorder: 'rgba(63, 98, 50, 0.22)',
    actionTextColor: NITOSI_COLORS.sageDark,
    closeColor: NITOSI_COLORS.muted,
  },
  error: {
    surfaceBg: NITOSI_COLORS.white,
    borderColor: 'rgba(184, 51, 42, 0.32)',
    iconBg: NITOSI_COLORS.redBg,
    iconColor: NITOSI_COLORS.red,
    titleColor: NITOSI_COLORS.obsidian,
    messageColor: NITOSI_COLORS.charcoal,
    actionBg: NITOSI_COLORS.redBg,
    actionBorder: 'rgba(184, 51, 42, 0.26)',
    actionTextColor: NITOSI_COLORS.red,
    closeColor: NITOSI_COLORS.muted,
  },
  warning: {
    surfaceBg: NITOSI_COLORS.white,
    borderColor: 'rgba(196, 138, 45, 0.34)',
    iconBg: NITOSI_COLORS.amberBg,
    iconColor: NITOSI_COLORS.amberDark,
    titleColor: NITOSI_COLORS.obsidian,
    messageColor: NITOSI_COLORS.charcoal,
    actionBg: NITOSI_COLORS.amberBg,
    actionBorder: 'rgba(196, 138, 45, 0.28)',
    actionTextColor: '#7C510B',
    closeColor: NITOSI_COLORS.muted,
  },
  info: {
    surfaceBg: NITOSI_COLORS.obsidian,
    borderColor: 'rgba(245, 242, 234, 0.14)',
    iconBg: 'rgba(245, 242, 234, 0.12)',
    iconColor: NITOSI_COLORS.boneElevated,
    titleColor: NITOSI_COLORS.boneElevated,
    messageColor: 'rgba(245, 242, 234, 0.88)',
    actionBg: 'rgba(245, 242, 234, 0.16)',
    actionBorder: 'rgba(245, 242, 234, 0.2)',
    actionTextColor: NITOSI_COLORS.boneElevated,
    closeColor: 'rgba(245, 242, 234, 0.65)',
  },
  loading: {
    surfaceBg: NITOSI_COLORS.obsidian,
    borderColor: 'rgba(245, 242, 234, 0.14)',
    iconBg: 'rgba(245, 242, 234, 0.12)',
    iconColor: NITOSI_COLORS.boneElevated,
    titleColor: NITOSI_COLORS.boneElevated,
    messageColor: 'rgba(245, 242, 234, 0.9)',
    actionBg: 'rgba(245, 242, 234, 0.16)',
    actionBorder: 'rgba(245, 242, 234, 0.2)',
    actionTextColor: NITOSI_COLORS.boneElevated,
    closeColor: 'rgba(245, 242, 234, 0.65)',
  },
};

function renderVariantIcon(variant: NotificationVariant, color: string) {
  switch (variant) {
    case 'success':
      return <CheckCircle2 size={16} color={color} strokeWidth={2.2} />;
    case 'error':
      return <AlertCircle size={16} color={color} strokeWidth={2.2} />;
    case 'warning':
      return <AlertTriangle size={16} color={color} strokeWidth={2.2} />;
    case 'loading':
      return <ActivityIndicator size="small" color={color} />;
    case 'info':
    default:
      return <Info size={16} color={color} strokeWidth={2.2} />;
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
  const scale = useRef(new Animated.Value(reducedMotion ? 1 : 0.97)).current;
  const dismissingRef = useRef(false);

  useEffect(() => {
    const anim = Animated.parallel([
      Animated.timing(opacity, {
        toValue: 1,
        duration: reducedMotion ? 110 : 200,
        easing: Easing.out(Easing.cubic),
        useNativeDriver: true,
      }),
      Animated.spring(translateY, {
        toValue: 0,
        tension: 220,
        friction: 24,
        useNativeDriver: true,
      }),
      Animated.spring(scale, {
        toValue: 1,
        tension: 220,
        friction: 24,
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
        duration: reducedMotion ? 90 : 145,
        easing: Easing.in(Easing.cubic),
        useNativeDriver: true,
      }),
      Animated.timing(translateY, {
        toValue: reducedMotion ? 0 : -14,
        duration: reducedMotion ? 90 : 145,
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

  const showCloseButton =
    item.dismissible && (item.persistent || item.variant === 'error' || Boolean(item.action));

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
          hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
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
    gap: NITOSI_SPACING.sm + 3,
    borderWidth: 1,
    borderRadius: NITOSI_RADII.lg,
    paddingVertical: 11,
    paddingHorizontal: 14,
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
    ...NITOSI_TYPOGRAPHY.cardTitle,
    fontSize: 13.5,
    lineHeight: 18,
    marginBottom: 1,
  },
  message: {
    fontSize: 13,
    fontWeight: '500',
    lineHeight: 18,
  },
  messageStandalone: {
    fontWeight: '600',
  },
  actionBtn: {
    minHeight: 34,
    paddingHorizontal: 11,
    paddingVertical: 6,
    borderRadius: NITOSI_RADII.sm,
    borderWidth: 1,
    justifyContent: 'center',
    alignItems: 'center',
    flexShrink: 0,
  },
  actionText: {
    fontSize: 12.5,
    fontWeight: '700',
  },
  closeBtn: {
    width: 32,
    height: 32,
    borderRadius: 8,
    justifyContent: 'center',
    alignItems: 'center',
    flexShrink: 0,
  },
});
