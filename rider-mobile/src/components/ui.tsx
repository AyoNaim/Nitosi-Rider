import React from 'react';
import {
  ActivityIndicator,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import { ArrowLeft } from 'lucide-react-native';
import {
  NITOSI_COLORS,
  NITOSI_RADII,
  NITOSI_SHADOWS,
  NITOSI_SPACING,
  NITOSI_TYPOGRAPHY,
} from '../theme/tokens';

export type ActionButtonVariant =
  | 'primary'
  | 'accent'
  | 'sage'
  | 'secondary'
  | 'danger'
  | 'dangerSolid'
  | 'ghost';

interface ActionButtonProps {
  label: string;
  onPress: () => void;
  variant?: ActionButtonVariant;
  size?: 'md' | 'sm';
  loading?: boolean;
  disabled?: boolean;
  leftIcon?: React.ReactNode;
  style?: StyleProp<ViewStyle>;
  accessibilityLabel?: string;
}

const BUTTON_THEMES: Record<
  ActionButtonVariant,
  { bg: string; border?: string; text: string; spinner: string }
> = {
  primary: {
    bg: NITOSI_COLORS.obsidian,
    text: NITOSI_COLORS.bone,
    spinner: NITOSI_COLORS.bone,
  },
  accent: {
    bg: NITOSI_COLORS.terracotta,
    text: NITOSI_COLORS.white,
    spinner: NITOSI_COLORS.white,
  },
  sage: {
    bg: NITOSI_COLORS.sageDark,
    text: NITOSI_COLORS.white,
    spinner: NITOSI_COLORS.white,
  },
  secondary: {
    bg: NITOSI_COLORS.white,
    border: NITOSI_COLORS.borderStrong,
    text: NITOSI_COLORS.obsidian,
    spinner: NITOSI_COLORS.obsidian,
  },
  danger: {
    bg: NITOSI_COLORS.redBg,
    border: 'rgba(184, 51, 42, 0.35)',
    text: NITOSI_COLORS.red,
    spinner: NITOSI_COLORS.red,
  },
  dangerSolid: {
    bg: NITOSI_COLORS.red,
    text: NITOSI_COLORS.white,
    spinner: NITOSI_COLORS.white,
  },
  ghost: {
    bg: 'transparent',
    text: NITOSI_COLORS.charcoal,
    spinner: NITOSI_COLORS.obsidian,
  },
};

export function ActionButton({
  label,
  onPress,
  variant = 'primary',
  size = 'md',
  loading = false,
  disabled = false,
  leftIcon,
  style,
  accessibilityLabel,
}: ActionButtonProps) {
  const theme = BUTTON_THEMES[variant];
  const isDisabled = disabled || loading;

  return (
    <TouchableOpacity
      activeOpacity={0.82}
      onPress={onPress}
      disabled={isDisabled}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel || label}
      accessibilityState={{ disabled: isDisabled, busy: loading }}
      style={[
        styles.buttonBase,
        size === 'sm' ? styles.buttonSm : styles.buttonMd,
        {
          backgroundColor: theme.bg,
          borderColor: theme.border || 'transparent',
          borderWidth: theme.border ? 1 : 0,
        },
        isDisabled && styles.buttonDisabled,
        style,
      ]}
    >
      {loading ? (
        <ActivityIndicator size="small" color={theme.spinner} />
      ) : (
        <View style={styles.buttonInner}>
          {leftIcon ? <View style={styles.buttonIcon}>{leftIcon}</View> : null}
          <Text
            style={[
              size === 'sm' ? styles.buttonTextSm : styles.buttonTextMd,
              { color: theme.text },
            ]}
            numberOfLines={1}
          >
            {label}
          </Text>
        </View>
      )}
    </TouchableOpacity>
  );
}

interface ScreenHeaderProps {
  backLabel?: string;
  onBack?: () => void;
  title: string;
  subtitle?: string;
  rightSlot?: React.ReactNode;
}

export function ScreenHeader({
  backLabel = 'Back',
  onBack,
  title,
  subtitle,
  rightSlot,
}: ScreenHeaderProps) {
  return (
    <View style={styles.headerWrap}>
      {onBack || rightSlot ? (
        <View style={styles.headerTopRow}>
          {onBack ? (
            <TouchableOpacity
              onPress={onBack}
              activeOpacity={0.7}
              style={styles.backButton}
              hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
              accessibilityRole="button"
              accessibilityLabel={backLabel}
            >
              <ArrowLeft size={17} color={NITOSI_COLORS.terracottaDark} strokeWidth={2.2} />
              <Text style={styles.backText}>{backLabel}</Text>
            </TouchableOpacity>
          ) : (
            <View />
          )}
          {rightSlot ? <View>{rightSlot}</View> : null}
        </View>
      ) : null}
      <Text style={NITOSI_TYPOGRAPHY.titleHero}>{title}</Text>
      {subtitle ? <Text style={[NITOSI_TYPOGRAPHY.body, styles.headerSubtitle]}>{subtitle}</Text> : null}
    </View>
  );
}

interface SectionHeaderProps {
  title: string;
  description?: string;
  rightElement?: React.ReactNode;
}

export function SectionHeader({ title, description, rightElement }: SectionHeaderProps) {
  return (
    <View style={styles.sectionHeader}>
      <View style={styles.sectionHeaderText}>
        <Text style={NITOSI_TYPOGRAPHY.eyebrow}>{title}</Text>
        {description ? (
          <Text style={[NITOSI_TYPOGRAPHY.helper, styles.sectionDesc]}>{description}</Text>
        ) : null}
      </View>
      {rightElement}
    </View>
  );
}

export function HairlineSurface({
  children,
  style,
}: {
  children: React.ReactNode;
  style?: StyleProp<ViewStyle>;
}) {
  return <View style={[styles.hairlineSurface, NITOSI_SHADOWS.card, style]}>{children}</View>;
}

const styles = StyleSheet.create({
  buttonBase: {
    borderRadius: NITOSI_RADII.md,
    justifyContent: 'center',
    alignItems: 'center',
    paddingHorizontal: NITOSI_SPACING.lg,
  },
  buttonMd: {
    minHeight: 50,
    paddingVertical: 13,
  },
  buttonSm: {
    minHeight: 44,
    paddingVertical: 10,
    paddingHorizontal: 14,
  },
  buttonDisabled: {
    opacity: 0.56,
  },
  buttonInner: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
  },
  buttonIcon: {
    marginRight: 8,
  },
  buttonTextMd: {
    fontSize: 15,
    fontWeight: '700',
    letterSpacing: -0.1,
  },
  buttonTextSm: {
    fontSize: 13.5,
    fontWeight: '700',
    letterSpacing: -0.05,
  },
  headerWrap: {
    marginBottom: NITOSI_SPACING.lg,
  },
  headerTopRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: NITOSI_SPACING.sm,
  },
  backButton: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    minHeight: 44,
    paddingRight: 12,
  },
  backText: {
    fontSize: 14,
    fontWeight: '700',
    color: NITOSI_COLORS.terracottaDark,
  },
  headerSubtitle: {
    marginTop: 4,
    color: NITOSI_COLORS.charcoal,
  },
  sectionHeader: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    justifyContent: 'space-between',
    gap: 12,
    marginBottom: NITOSI_SPACING.sm + 2,
  },
  sectionHeaderText: {
    flex: 1,
  },
  sectionDesc: {
    marginTop: 2,
  },
  hairlineSurface: {
    backgroundColor: NITOSI_COLORS.white,
    borderWidth: 1,
    borderColor: NITOSI_COLORS.border,
    borderRadius: NITOSI_RADII.lg,
    padding: NITOSI_SPACING.lg,
  },
});
