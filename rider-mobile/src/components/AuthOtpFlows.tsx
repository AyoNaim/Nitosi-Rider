import React, { useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Keyboard,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import {
  ArrowLeft,
  CheckCircle2,
  KeyRound,
  Lock,
  Mail,
  MailCheck,
  RefreshCw,
} from 'lucide-react-native';
import { ApiRequestError, riderApi } from '../lib/api';
import { BACK_PRIORITY, useHardwareBackHandler } from '../navigation/hardwareBack';
import { useNotify } from '../notifications';
import { NITOSI_COLORS, NITOSI_FONTS, NITOSI_RADII, NITOSI_TYPOGRAPHY } from '../theme/tokens';
import { FormField } from './FormField';

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

interface OtpDigitInputProps {
  value: string;
  onChange: (next: string) => void;
  disabled?: boolean;
  hasError?: boolean;
  autoFocus?: boolean;
  onComplete?: (code: string) => void;
}

export function OtpDigitInput({
  value,
  onChange,
  disabled = false,
  hasError = false,
  autoFocus = true,
  onComplete,
}: OtpDigitInputProps) {
  const inputRef = useRef<TextInput>(null);
  const [focused, setFocused] = useState(false);

  const digits = value.replace(/\D/g, '').slice(0, 6);

  const handleChangeText = (raw: string) => {
    const cleaned = raw.replace(/\D/g, '').slice(0, 6);
    onChange(cleaned);
    if (cleaned.length === 6 && onComplete) {
      onComplete(cleaned);
    }
  };

  return (
    <Pressable
      onPress={() => {
        if (!disabled) {
          inputRef.current?.focus();
        }
      }}
      style={styles.otpContainer}
      accessibilityRole="none"
    >
      <TextInput
        ref={inputRef}
        value={digits}
        onChangeText={handleChangeText}
        keyboardType="number-pad"
        textContentType="oneTimeCode"
        autoComplete={Platform.OS === 'android' ? 'sms-otp' : 'one-time-code'}
        maxLength={6}
        editable={!disabled}
        autoFocus={autoFocus}
        caretHidden
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        style={styles.hiddenOtpInput}
        accessibilityLabel="6-digit verification code"
      />
      <View style={styles.otpRow} pointerEvents="none">
        {Array.from({ length: 6 }).map((_, index) => {
          const char = digits[index] || '';
          const isActive =
            focused &&
            !disabled &&
            (index === digits.length || (digits.length === 6 && index === 5));
          return (
            <View
              key={index}
              style={[
                styles.otpBox,
                char ? styles.otpBoxFilled : null,
                isActive ? styles.otpBoxActive : null,
                hasError ? styles.otpBoxError : null,
                disabled ? styles.otpBoxDisabled : null,
              ]}
            >
              <Text style={styles.otpChar}>{char}</Text>
            </View>
          );
        })}
      </View>
    </Pressable>
  );
}

interface EmailOtpVerificationCardProps {
  email: string;
  initialCooldownSeconds?: number;
  subtitle?: string;
  onVerified: (data: { token: string; user: { id: string; role: string; email: string } }) => Promise<void> | void;
  onBack: () => void;
}

export function EmailOtpVerificationCard({
  email,
  initialCooldownSeconds = 45,
  subtitle,
  onVerified,
  onBack,
}: EmailOtpVerificationCardProps) {
  const notify = useNotify();
  const [code, setCode] = useState('');
  const [loading, setLoading] = useState(false);
  const [resending, setResending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [cooldown, setCooldown] = useState(initialCooldownSeconds);

  useEffect(() => {
    if (cooldown <= 0) return;
    const timer = setInterval(() => {
      setCooldown((prev) => (prev > 0 ? prev - 1 : 0));
    }, 1000);
    return () => clearInterval(timer);
  }, [cooldown]);

  useHardwareBackHandler(
    () => {
      if (loading) return true;
      onBack();
      return true;
    },
    { priority: BACK_PRIORITY.INLINE_PANEL },
  );

  const submitOtp = async (otpValue: string) => {
    if (loading) return;
    const clean = otpValue.replace(/\D/g, '');
    if (clean.length !== 6) {
      setError('Enter the complete 6-digit verification code sent to your email.');
      return;
    }

    Keyboard.dismiss();
    setError(null);
    setLoading(true);
    try {
      const res = await riderApi.verifyEmailOtp(email, clean);
      await onVerified(res);
    } catch (err) {
      const msg =
        err instanceof ApiRequestError
          ? err.message
          : 'Verification failed. Please check the 6-digit code.';
      setError(msg);
      if (
        err instanceof ApiRequestError &&
        err.meta &&
        typeof err.meta.retryAfterSeconds === 'number'
      ) {
        setCooldown(err.meta.retryAfterSeconds);
      }
    } finally {
      setLoading(false);
    }
  };

  const handleResend = async () => {
    if (cooldown > 0 || resending || loading) return;
    setError(null);
    setResending(true);
    try {
      const res = await riderApi.resendVerificationOtp(email);
      setCooldown(res.resendCooldownSeconds ?? 45);
      setCode('');
      notify.info(res.message || `Check ${email} for your new 6-digit code.`, {
        dedupeKey: 'otp-resend',
      });
    } catch (err) {
      const msg =
        err instanceof ApiRequestError ? err.message : 'Unable to resend code right now.';
      setError(msg);
      if (
        err instanceof ApiRequestError &&
        err.meta &&
        typeof err.meta.retryAfterSeconds === 'number'
      ) {
        setCooldown(err.meta.retryAfterSeconds);
      }
    } finally {
      setResending(false);
    }
  };

  return (
    <View style={styles.cardWrap}>
      <View style={styles.iconHeadingRow}>
        <View style={styles.badgeIconBox}>
          <MailCheck size={20} color={NITOSI_COLORS.terracottaDark} strokeWidth={2} />
        </View>
        <View style={styles.headingCopy}>
          <Text style={styles.cardTitle}>Verify your email</Text>
          <Text style={styles.cardSubtitle}>
            {subtitle || `Enter the 6-digit code sent to ${email}.`}
          </Text>
        </View>
      </View>

      <Text style={styles.fieldCaption}>6-Digit Security Code</Text>
      <OtpDigitInput
        value={code}
        onChange={(next) => {
          setCode(next);
          if (error) setError(null);
        }}
        disabled={loading}
        hasError={Boolean(error)}
        onComplete={(completed) => {
          submitOtp(completed).catch(() => {});
        }}
      />

      {error ? <Text style={styles.errorText}>{error}</Text> : null}

      <TouchableOpacity
        style={[styles.primaryBtn, (loading || code.replace(/\D/g, '').length !== 6) && styles.btnDisabled]}
        onPress={() => {
          submitOtp(code).catch(() => {});
        }}
        disabled={loading || code.replace(/\D/g, '').length !== 6}
        activeOpacity={0.86}
        accessibilityRole="button"
        accessibilityLabel="Verify email code"
      >
        {loading ? (
          <ActivityIndicator color={NITOSI_COLORS.bone} />
        ) : (
          <Text style={styles.primaryBtnText}>Verify Email & Continue</Text>
        )}
      </TouchableOpacity>

      <View style={styles.metaActionRow}>
        <TouchableOpacity
          onPress={onBack}
          disabled={loading}
          style={styles.inlineLinkBtn}
          hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
          accessibilityRole="button"
        >
          <ArrowLeft size={15} color={NITOSI_COLORS.charcoal} strokeWidth={2} />
          <Text style={styles.inlineBackText}>Back</Text>
        </TouchableOpacity>

        <TouchableOpacity
          onPress={() => {
            handleResend().catch(() => {});
          }}
          disabled={cooldown > 0 || resending || loading}
          style={styles.inlineLinkBtn}
          hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
          accessibilityRole="button"
        >
          <RefreshCw size={14} color={cooldown > 0 ? NITOSI_COLORS.muted : NITOSI_COLORS.terracottaDark} />
          <Text
            style={[
              styles.inlineResendText,
              cooldown > 0 ? styles.inlineResendDisabled : null,
            ]}
          >
            {resending
              ? 'Sending…'
              : cooldown > 0
                ? `Resend in ${cooldown}s`
                : 'Resend code'}
          </Text>
        </TouchableOpacity>
      </View>

      <Text style={styles.expiryNote}>
        Codes expire after 10 minutes. Check spam or promotions if it does not arrive within a minute.
      </Text>
    </View>
  );
}

interface PasswordResetFlowProps {
  initialEmail?: string;
  onBackToLogin: () => void;
}

type ResetStep = 'EMAIL' | 'OTP' | 'PASSWORD' | 'DONE';

export function PasswordResetFlow({ initialEmail = '', onBackToLogin }: PasswordResetFlowProps) {
  const notify = useNotify();
  const [step, setStep] = useState<ResetStep>('EMAIL');
  const [email, setEmail] = useState(initialEmail);
  const [code, setCode] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [loading, setLoading] = useState(false);
  const [resending, setResending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [cooldown, setCooldown] = useState(0);

  const confirmRef = useRef<TextInput>(null);

  useEffect(() => {
    if (cooldown <= 0) return;
    const timer = setInterval(() => {
      setCooldown((prev) => (prev > 0 ? prev - 1 : 0));
    }, 1000);
    return () => clearInterval(timer);
  }, [cooldown]);

  const handleBack = () => {
    if (loading) return;
    setError(null);
    if (step === 'OTP') {
      setStep('EMAIL');
      return;
    }
    if (step === 'PASSWORD') {
      setStep('OTP');
      return;
    }
    onBackToLogin();
  };

  useHardwareBackHandler(
    () => {
      handleBack();
      return true;
    },
    { priority: BACK_PRIORITY.INLINE_PANEL },
  );

  const handleRequestOtp = async (isResend = false) => {
    const trimmed = email.trim().toLowerCase();
    if (!trimmed || !EMAIL_PATTERN.test(trimmed)) {
      setError('Enter a valid email address.');
      return;
    }

    Keyboard.dismiss();
    setError(null);
    if (isResend) {
      setResending(true);
    } else {
      setLoading(true);
    }

    try {
      const res = await riderApi.requestPasswordReset(trimmed);
      setEmail(trimmed);
      setCooldown(res.resendCooldownSeconds ?? 45);
      setCode('');
      setStep('OTP');
      notify.info(
        res.message || 'If an account matches that email, a 6-digit reset code has been sent.',
        { dedupeKey: 'pwd-reset-otp' },
      );
    } catch (err) {
      const msg =
        err instanceof ApiRequestError
          ? err.message
          : 'Could not send reset code right now. Please try again.';
      setError(msg);
      if (
        err instanceof ApiRequestError &&
        err.meta &&
        typeof err.meta.retryAfterSeconds === 'number'
      ) {
        setCooldown(err.meta.retryAfterSeconds);
      }
    } finally {
      setLoading(false);
      setResending(false);
    }
  };

  const handleVerifyOtp = async (otpValue: string) => {
    if (loading) return;
    const clean = otpValue.replace(/\D/g, '');
    if (clean.length !== 6) {
      setError('Enter the 6-digit code sent to your email.');
      return;
    }

    Keyboard.dismiss();
    setError(null);
    setLoading(true);
    try {
      await riderApi.verifyPasswordResetOtp(email, clean);
      setCode(clean);
      setStep('PASSWORD');
    } catch (err) {
      const msg =
        err instanceof ApiRequestError
          ? err.message
          : 'Invalid or expired code. Please check and retry.';
      setError(msg);
    } finally {
      setLoading(false);
    }
  };

  const handleResetPassword = async () => {
    if (loading) return;
    if (newPassword.length < 8) {
      setError('New password must be at least 8 characters.');
      return;
    }
    if (newPassword !== confirmPassword) {
      setError('Passwords do not match.');
      return;
    }

    Keyboard.dismiss();
    setError(null);
    setLoading(true);
    try {
      const res = await riderApi.resetPassword(email, code, newPassword);
      setStep('DONE');
      notify.success(res.message || 'Password updated. Sign in with your new password.', {
        dedupeKey: 'pwd-reset-done',
      });
    } catch (err) {
      const msg =
        err instanceof ApiRequestError
          ? err.message
          : 'Unable to reset password right now. Please try again.';
      setError(msg);
    } finally {
      setLoading(false);
    }
  };

  if (step === 'DONE') {
    return (
      <View style={styles.cardWrap}>
        <View style={styles.iconHeadingRow}>
          <View style={styles.successIconBox}>
            <CheckCircle2 size={22} color={NITOSI_COLORS.sageDark} strokeWidth={2} />
          </View>
          <View style={styles.headingCopy}>
            <Text style={styles.cardTitle}>Password updated</Text>
            <Text style={styles.cardSubtitle}>
              All previous sessions have been signed out. Sign in with your new password to continue riding.
            </Text>
          </View>
        </View>

        <TouchableOpacity
          style={styles.primaryBtn}
          onPress={onBackToLogin}
          activeOpacity={0.86}
          accessibilityRole="button"
        >
          <Text style={styles.primaryBtnText}>Back to Sign In</Text>
        </TouchableOpacity>
      </View>
    );
  }

  return (
    <View style={styles.cardWrap}>
      <View style={styles.iconHeadingRow}>
        <View style={styles.badgeIconBox}>
          <KeyRound size={20} color={NITOSI_COLORS.terracottaDark} strokeWidth={2} />
        </View>
        <View style={styles.headingCopy}>
          <Text style={styles.cardTitle}>
            {step === 'EMAIL'
              ? 'Reset your password'
              : step === 'OTP'
                ? 'Enter reset code'
                : 'Choose a new password'}
          </Text>
          <Text style={styles.cardSubtitle}>
            {step === 'EMAIL'
              ? 'Enter the email address for your Nítòsí Rider account to receive a 6-digit code.'
              : step === 'OTP'
                ? `We sent a 6-digit code to ${email} if an account matches.`
                : 'Create a strong password with at least 8 characters. Active sessions will be signed out.'}
          </Text>
        </View>
      </View>

      {step === 'EMAIL' ? (
        <View>
          <FormField
            label="Email Address"
            placeholder="rider@nitosi.ng"
            keyboardType="email-address"
            autoCapitalize="none"
            autoCorrect={false}
            autoComplete="email"
            textContentType="emailAddress"
            returnKeyType="done"
            editable={!loading}
            value={email}
            onChangeText={(text) => {
              setEmail(text);
              if (error) setError(null);
            }}
            onSubmitEditing={() => {
              handleRequestOtp(false).catch(() => {});
            }}
            error={error}
            leftIcon={<Mail size={18} color={NITOSI_COLORS.muted} strokeWidth={1.9} />}
          />

          <TouchableOpacity
            style={[styles.primaryBtn, loading && styles.btnDisabled]}
            onPress={() => {
              handleRequestOtp(false).catch(() => {});
            }}
            disabled={loading}
            activeOpacity={0.86}
            accessibilityRole="button"
          >
            {loading ? (
              <ActivityIndicator color={NITOSI_COLORS.bone} />
            ) : (
              <Text style={styles.primaryBtnText}>Send 6-Digit Reset Code</Text>
            )}
          </TouchableOpacity>
        </View>
      ) : null}

      {step === 'OTP' ? (
        <View>
          <Text style={styles.fieldCaption}>6-Digit Reset Code</Text>
          <OtpDigitInput
            value={code}
            onChange={(next) => {
              setCode(next);
              if (error) setError(null);
            }}
            disabled={loading}
            hasError={Boolean(error)}
            onComplete={(completed) => {
              handleVerifyOtp(completed).catch(() => {});
            }}
          />

          {error ? <Text style={styles.errorText}>{error}</Text> : null}

          <TouchableOpacity
            style={[styles.primaryBtn, (loading || code.replace(/\D/g, '').length !== 6) && styles.btnDisabled]}
            onPress={() => {
              handleVerifyOtp(code).catch(() => {});
            }}
            disabled={loading || code.replace(/\D/g, '').length !== 6}
            activeOpacity={0.86}
            accessibilityRole="button"
          >
            {loading ? (
              <ActivityIndicator color={NITOSI_COLORS.bone} />
            ) : (
              <Text style={styles.primaryBtnText}>Verify Code</Text>
            )}
          </TouchableOpacity>

          <View style={styles.resendOnlyRow}>
            <TouchableOpacity
              onPress={() => {
                handleRequestOtp(true).catch(() => {});
              }}
              disabled={cooldown > 0 || resending || loading}
              style={styles.inlineLinkBtn}
              accessibilityRole="button"
            >
              <RefreshCw
                size={14}
                color={cooldown > 0 ? NITOSI_COLORS.muted : NITOSI_COLORS.terracottaDark}
              />
              <Text
                style={[
                  styles.inlineResendText,
                  cooldown > 0 ? styles.inlineResendDisabled : null,
                ]}
              >
                {resending
                  ? 'Sending…'
                  : cooldown > 0
                    ? `Resend in ${cooldown}s`
                    : 'Resend code'}
              </Text>
            </TouchableOpacity>
          </View>
        </View>
      ) : null}

      {step === 'PASSWORD' ? (
        <View>
          <FormField
            label="New Password"
            placeholder="Minimum 8 characters"
            isPassword
            autoCapitalize="none"
            autoCorrect={false}
            autoComplete="password-new"
            textContentType="newPassword"
            returnKeyType="next"
            blurOnSubmit={false}
            editable={!loading}
            value={newPassword}
            onChangeText={(text) => {
              setNewPassword(text);
              if (error) setError(null);
            }}
            onSubmitEditing={() => confirmRef.current?.focus()}
            leftIcon={<Lock size={18} color={NITOSI_COLORS.muted} strokeWidth={1.9} />}
          />

          <FormField
            ref={confirmRef}
            label="Confirm New Password"
            placeholder="Re-enter your new password"
            isPassword
            autoCapitalize="none"
            autoCorrect={false}
            autoComplete="password-new"
            textContentType="newPassword"
            returnKeyType="done"
            editable={!loading}
            value={confirmPassword}
            onChangeText={(text) => {
              setConfirmPassword(text);
              if (error) setError(null);
            }}
            onSubmitEditing={() => {
              handleResetPassword().catch(() => {});
            }}
            error={error}
            leftIcon={<Lock size={18} color={NITOSI_COLORS.muted} strokeWidth={1.9} />}
          />

          <TouchableOpacity
            style={[styles.primaryBtn, loading && styles.btnDisabled]}
            onPress={() => {
              handleResetPassword().catch(() => {});
            }}
            disabled={loading}
            activeOpacity={0.86}
            accessibilityRole="button"
          >
            {loading ? (
              <ActivityIndicator color={NITOSI_COLORS.bone} />
            ) : (
              <Text style={styles.primaryBtnText}>Update Password</Text>
            )}
          </TouchableOpacity>
        </View>
      ) : null}

      <TouchableOpacity
        onPress={handleBack}
        disabled={loading}
        style={styles.backFooterBtn}
        hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
        accessibilityRole="button"
      >
        <ArrowLeft size={15} color={NITOSI_COLORS.charcoal} strokeWidth={2} />
        <Text style={styles.inlineBackText}>
          {step === 'EMAIL' ? 'Back to Sign In' : step === 'OTP' ? 'Change email' : 'Back to code'}
        </Text>
      </TouchableOpacity>
    </View>
  );
}

const styles = StyleSheet.create({
  cardWrap: {
    gap: 12,
  },
  iconHeadingRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 12,
    marginBottom: 4,
  },
  badgeIconBox: {
    width: 40,
    height: 40,
    borderRadius: NITOSI_RADII.md,
    backgroundColor: NITOSI_COLORS.terracottaSoft,
    borderWidth: 1,
    borderColor: NITOSI_COLORS.boneBorder,
    justifyContent: 'center',
    alignItems: 'center',
    marginTop: 2,
  },
  successIconBox: {
    width: 40,
    height: 40,
    borderRadius: NITOSI_RADII.md,
    backgroundColor: NITOSI_COLORS.sageBg,
    borderWidth: 1,
    borderColor: NITOSI_COLORS.sage,
    justifyContent: 'center',
    alignItems: 'center',
    marginTop: 2,
  },
  headingCopy: {
    flex: 1,
    gap: 4,
  },
  cardTitle: {
    ...NITOSI_TYPOGRAPHY.titleSection,
  },
  cardSubtitle: {
    ...NITOSI_TYPOGRAPHY.body,
    fontSize: 13.5,
    lineHeight: 19,
  },
  fieldCaption: {
    ...NITOSI_TYPOGRAPHY.label,
    marginTop: 2,
    marginBottom: -4,
  },
  otpContainer: {
    position: 'relative',
    width: '100%',
  },
  hiddenOtpInput: {
    position: 'absolute',
    opacity: 0.01,
    height: 54,
    width: '100%',
    zIndex: 2,
  },
  otpRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    gap: 8,
  },
  otpBox: {
    flex: 1,
    height: 54,
    borderRadius: NITOSI_RADII.md,
    borderWidth: 1,
    borderColor: NITOSI_COLORS.borderStrong,
    backgroundColor: NITOSI_COLORS.white,
    justifyContent: 'center',
    alignItems: 'center',
  },
  otpBoxFilled: {
    borderColor: NITOSI_COLORS.obsidian,
    backgroundColor: NITOSI_COLORS.white,
  },
  otpBoxActive: {
    borderWidth: 1.8,
    borderColor: NITOSI_COLORS.terracottaDark,
  },
  otpBoxError: {
    borderWidth: 1.5,
    borderColor: NITOSI_COLORS.red,
    backgroundColor: '#FFFDFC',
  },
  otpBoxDisabled: {
    opacity: 0.6,
  },
  otpChar: {
    fontFamily: NITOSI_FONTS.mono,
    fontSize: 22,
    fontWeight: '700',
    color: NITOSI_COLORS.obsidian,
  },
  errorText: {
    ...(Platform.OS === 'android' ? { includeFontPadding: false } : {}),
    fontFamily: NITOSI_FONTS.medium,
    fontSize: 12.5,
    fontWeight: '600',
    lineHeight: 17,
    color: NITOSI_COLORS.red,
  },
  primaryBtn: {
    minHeight: 52,
    backgroundColor: NITOSI_COLORS.obsidian,
    borderRadius: NITOSI_RADII.md,
    justifyContent: 'center',
    alignItems: 'center',
    paddingHorizontal: 18,
    marginTop: 4,
  },
  btnDisabled: {
    opacity: 0.52,
  },
  primaryBtnText: {
    fontFamily: NITOSI_FONTS.medium,
    fontSize: 15,
    fontWeight: '600',
    color: NITOSI_COLORS.bone,
  },
  metaActionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginTop: 2,
  },
  resendOnlyRow: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    marginTop: 8,
  },
  inlineLinkBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    minHeight: 36,
  },
  inlineBackText: {
    fontFamily: NITOSI_FONTS.medium,
    fontSize: 13.5,
    fontWeight: '600',
    color: NITOSI_COLORS.charcoal,
  },
  inlineResendText: {
    fontFamily: NITOSI_FONTS.medium,
    fontSize: 13.5,
    fontWeight: '600',
    color: NITOSI_COLORS.terracottaDark,
  },
  inlineResendDisabled: {
    color: NITOSI_COLORS.muted,
  },
  backFooterBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    minHeight: 40,
    marginTop: 4,
  },
  expiryNote: {
    ...NITOSI_TYPOGRAPHY.helper,
    textAlign: 'center',
    lineHeight: 17,
  },
});
