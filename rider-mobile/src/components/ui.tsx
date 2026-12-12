import React from 'react';
import {
  ActivityIndicator,
  Modal,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import { ArrowLeft, ChevronRight } from 'lucide-react-native';
import {
  NITOSI_COLORS,
  NITOSI_FONTS,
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
    border: 'rgba(184, 51, 42, 0.32)',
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
              <ArrowLeft size={17} color={NITOSI_COLORS.terracottaDark} strokeWidth={2.1} />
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

export function HairlineDivider({ inset = 0 }: { inset?: number }) {
  return <View style={[styles.hairlineDivider, inset > 0 && { marginLeft: inset }]} />;
}

interface ListRowProps {
  icon?: React.ReactNode;
  title: string;
  subtitle?: string;
  rightValue?: string;
  rightSlot?: React.ReactNode;
  showChevron?: boolean;
  tone?: 'default' | 'destructive';
  onPress?: () => void;
  disabled?: boolean;
  showDivider?: boolean;
  accessibilityLabel?: string;
}

/**
 * Clean monochrome list row without background icon squares or boxed clutter.
 */
export function ListRow({
  icon,
  title,
  subtitle,
  rightValue,
  rightSlot,
  showChevron = false,
  tone = 'default',
  onPress,
  disabled = false,
  showDivider = false,
  accessibilityLabel,
}: ListRowProps) {
  const isInteractive = Boolean(onPress) && !disabled;
  const content = (
    <View style={styles.listRowInner}>
      {icon ? <View style={styles.listRowIcon}>{icon}</View> : null}
      <View style={styles.listRowBody}>
        <Text
          style={[styles.listRowTitle, tone === 'destructive' && styles.listRowTitleDestructive]}
          numberOfLines={2}
        >
          {title}
        </Text>
        {subtitle ? (
          <Text style={styles.listRowSubtitle} numberOfLines={2}>
            {subtitle}
          </Text>
        ) : null}
      </View>
      {rightValue ? <Text style={styles.listRowRightValue}>{rightValue}</Text> : null}
      {rightSlot}
      {showChevron ? (
        <ChevronRight
          size={17}
          color={tone === 'destructive' ? NITOSI_COLORS.red : NITOSI_COLORS.muted}
          strokeWidth={1.9}
        />
      ) : null}
    </View>
  );

  return (
    <View>
      {onPress ? (
        <TouchableOpacity
          onPress={onPress}
          disabled={!isInteractive}
          activeOpacity={0.72}
          style={[styles.listRowTouch, disabled && styles.listRowDisabled]}
          accessibilityRole="button"
          accessibilityLabel={accessibilityLabel || title}
          accessibilityState={{ disabled }}
        >
          {content}
        </TouchableOpacity>
      ) : (
        <View style={styles.listRowTouch}>{content}</View>
      )}
      {showDivider ? <HairlineDivider inset={icon ? 28 : 0} /> : null}
    </View>
  );
}

interface ConfirmDialogModalProps {
  visible: boolean;
  title: string;
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
  confirmVariant?: ActionButtonVariant;
  onConfirm: () => void;
  onCancel: () => void;
}

export function ConfirmDialogModal({
  visible,
  title,
  message,
  confirmLabel = 'Confirm',
  cancelLabel = 'Cancel',
  confirmVariant = 'dangerSolid',
  onConfirm,
  onCancel,
}: ConfirmDialogModalProps) {
  if (!visible) return null;

  return (
    <Modal
      visible={visible}
      transparent
      animationType="fade"
      statusBarTranslucent
      onRequestClose={onCancel}
    >
      <Pressable style={styles.dialogBackdrop} onPress={onCancel}>
        <Pressable style={[styles.dialogCard, NITOSI_SHADOWS.floating]} onPress={() => {}}>
          <Text style={NITOSI_TYPOGRAPHY.titleSection}>{title}</Text>
          <Text style={[NITOSI_TYPOGRAPHY.body, styles.dialogMessage]}>{message}</Text>
          <View style={styles.dialogActions}>
            <ActionButton
              label={cancelLabel}
              variant="secondary"
              size="sm"
              onPress={onCancel}
              style={styles.dialogBtn}
            />
            <ActionButton
              label={confirmLabel}
              variant={confirmVariant}
              size="sm"
              onPress={onConfirm}
              style={styles.dialogBtn}
            />
          </View>
        </Pressable>
      </Pressable>
    </Modal>
  );
}

const ANDROID_TEXT_BASE = Platform.OS === 'android' ? { includeFontPadding: false } : {};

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
    ...ANDROID_TEXT_BASE,
    fontFamily: NITOSI_FONTS.medium,
    fontSize: 15,
    fontWeight: '600',
    letterSpacing: -0.1,
  },
  buttonTextSm: {
    ...ANDROID_TEXT_BASE,
    fontFamily: NITOSI_FONTS.medium,
    fontSize: 13.5,
    fontWeight: '600',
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
    ...ANDROID_TEXT_BASE,
    fontFamily: NITOSI_FONTS.medium,
    fontSize: 14,
    fontWeight: '600',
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
  hairlineDivider: {
    height: 1,
    backgroundColor: NITOSI_COLORS.border,
  },
  listRowTouch: {
    minHeight: 50,
    paddingVertical: 11,
    justifyContent: 'center',
  },
  listRowDisabled: {
    opacity: 0.55,
  },
  listRowInner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  listRowIcon: {
    width: 20,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  listRowBody: {
    flex: 1,
    minWidth: 0,
  },
  listRowTitle: {
    ...ANDROID_TEXT_BASE,
    fontFamily: NITOSI_FONTS.medium,
    fontSize: 14.5,
    fontWeight: '600',
    lineHeight: 19,
    color: NITOSI_COLORS.obsidian,
  },
  listRowTitleDestructive: {
    color: NITOSI_COLORS.red,
  },
  listRowSubtitle: {
    ...ANDROID_TEXT_BASE,
    fontFamily: NITOSI_FONTS.regular,
    fontSize: 12.5,
    fontWeight: '400',
    lineHeight: 17,
    color: NITOSI_COLORS.muted,
    marginTop: 2,
  },
  listRowRightValue: {
    ...ANDROID_TEXT_BASE,
    fontFamily: NITOSI_FONTS.medium,
    fontSize: 13,
    fontWeight: '500',
    color: NITOSI_COLORS.muted,
  },
  dialogBackdrop: {
    flex: 1,
    backgroundColor: NITOSI_COLORS.scrim,
    justifyContent: 'center',
    padding: NITOSI_SPACING.xl,
  },
  dialogCard: {
    backgroundColor: NITOSI_COLORS.white,
    borderRadius: NITOSI_RADII.lg,
    borderWidth: 1,
    borderColor: NITOSI_COLORS.border,
    padding: NITOSI_SPACING.xl,
  },
  dialogMessage: {
    marginTop: 8,
    marginBottom: 18,
    color: NITOSI_COLORS.charcoal,
  },
  dialogActions: {
    flexDirection: 'row',
    gap: 10,
  },
  dialogBtn: {
    flex: 1,
  },
});
