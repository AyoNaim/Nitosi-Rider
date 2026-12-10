import React, { forwardRef, useState } from 'react';
import {
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
  type TextInputProps,
} from 'react-native';
import { Eye, EyeOff } from 'lucide-react-native';
import { NITOSI_COLORS, NITOSI_RADII } from '../theme/tokens';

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
              <EyeOff size={19} color={NITOSI_COLORS.charcoal} />
            ) : (
              <Eye size={19} color={NITOSI_COLORS.charcoal} />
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
    marginBottom: 16,
  },
  label: {
    fontSize: 13,
    fontWeight: '700',
    color: NITOSI_COLORS.obsidian,
    marginBottom: 7,
    letterSpacing: 0.1,
  },
  inputBox: {
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: 52,
    backgroundColor: NITOSI_COLORS.white,
    borderWidth: 1.5,
    borderColor: NITOSI_COLORS.boneBorder,
    borderRadius: NITOSI_RADII.md,
    paddingHorizontal: 14,
  },
  inputBoxFocused: {
    borderColor: NITOSI_COLORS.obsidian,
    backgroundColor: NITOSI_COLORS.white,
  },
  inputBoxError: {
    borderColor: NITOSI_COLORS.red,
    backgroundColor: '#FFFDFD',
  },
  leftIcon: {
    marginRight: 10,
  },
  input: {
    flex: 1,
    fontSize: 15,
    fontWeight: '500',
    color: NITOSI_COLORS.obsidian,
    paddingVertical: 13,
  },
  eyeButton: {
    minWidth: 44,
    minHeight: 44,
    justifyContent: 'center',
    alignItems: 'flex-end',
  },
  errorText: {
    marginTop: 6,
    fontSize: 12,
    fontWeight: '600',
    color: NITOSI_COLORS.red,
  },
  helperText: {
    marginTop: 6,
    fontSize: 12,
    color: NITOSI_COLORS.muted,
  },
});
