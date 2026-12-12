import React, { forwardRef, useState } from 'react';
import {
  Platform,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
  type TextInputProps,
} from 'react-native';
import { Eye, EyeOff } from 'lucide-react-native';
import { NITOSI_COLORS, NITOSI_FONTS, NITOSI_RADII, NITOSI_TYPOGRAPHY } from '../theme/tokens';

interface FormFieldProps extends TextInputProps {
  label: string;
  error?: string | null;
  helperText?: string;
  leftIcon?: React.ReactNode;
  isPassword?: boolean;
}

export const FormField = forwardRef<TextInput, FormFieldProps>(function FormField(
  { label, error, helperText, leftIcon, isPassword = false, style, ...rest },
  ref,
) {
  const [focused, setFocused] = useState(false);
  const [revealed, setRevealed] = useState(false);

  const hasError = Boolean(error);

  return (
    <View style={styles.wrapper}>
      <Text style={styles.label}>{label}</Text>
      <View
        style={[
          styles.inputBox,
          focused && styles.inputBoxFocused,
          hasError && styles.inputBoxError,
        ]}
      >
        {leftIcon ? <View style={styles.leftIcon}>{leftIcon}</View> : null}
        <TextInput
          ref={ref}
          style={[styles.input, style]}
          placeholderTextColor={NITOSI_COLORS.muted}
          secureTextEntry={isPassword && !revealed}
          onFocus={(e) => {
            setFocused(true);
            rest.onFocus?.(e);
          }}
          onBlur={(e) => {
            setFocused(false);
            rest.onBlur?.(e);
          }}
          {...rest}
        />
        {isPassword ? (
          <TouchableOpacity
            onPress={() => setRevealed((prev) => !prev)}
            style={styles.eyeButton}
            hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
            accessibilityRole="button"
            accessibilityLabel={revealed ? 'Hide password' : 'Show password'}
          >
            {revealed ? (
              <EyeOff size={18} color={NITOSI_COLORS.charcoal} strokeWidth={1.9} />
            ) : (
              <Eye size={18} color={NITOSI_COLORS.charcoal} strokeWidth={1.9} />
            )}
          </TouchableOpacity>
        ) : null}
      </View>
      {error ? (
        <Text style={styles.errorText}>{error}</Text>
      ) : helperText ? (
        <Text style={styles.helperText}>{helperText}</Text>
      ) : null}
    </View>
  );
});

const styles = StyleSheet.create({
  wrapper: {
    marginBottom: 14,
  },
  label: {
    ...NITOSI_TYPOGRAPHY.label,
    marginBottom: 6,
  },
  inputBox: {
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: 50,
    backgroundColor: NITOSI_COLORS.white,
    borderWidth: 1,
    borderColor: NITOSI_COLORS.borderStrong,
    borderRadius: NITOSI_RADII.md,
    paddingHorizontal: 14,
  },
  inputBoxFocused: {
    borderWidth: 1.5,
    borderColor: NITOSI_COLORS.obsidian,
    backgroundColor: NITOSI_COLORS.white,
  },
  inputBoxError: {
    borderWidth: 1.5,
    borderColor: NITOSI_COLORS.red,
    backgroundColor: '#FFFDFC',
  },
  leftIcon: {
    marginRight: 10,
  },
  input: {
    flex: 1,
    ...(Platform.OS === 'android' ? { includeFontPadding: false } : {}),
    fontFamily: NITOSI_FONTS.regular,
    fontSize: 15,
    fontWeight: '500',
    color: NITOSI_COLORS.obsidian,
    paddingVertical: 12,
  },
  eyeButton: {
    minWidth: 44,
    minHeight: 44,
    justifyContent: 'center',
    alignItems: 'flex-end',
  },
  errorText: {
    marginTop: 5,
    ...(Platform.OS === 'android' ? { includeFontPadding: false } : {}),
    fontFamily: NITOSI_FONTS.medium,
    fontSize: 12,
    fontWeight: '600',
    lineHeight: 16,
    color: NITOSI_COLORS.red,
  },
  helperText: {
    marginTop: 5,
    ...NITOSI_TYPOGRAPHY.helper,
  },
});
