import React, { useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Animated,
  Keyboard,
  KeyboardAvoidingView,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  TouchableWithoutFeedback,
  View,
} from 'react-native';
import { ArrowRight, HelpCircle, Lock, Mail } from 'lucide-react-native';
import { NITOSI_COLORS, NITOSI_FONTS, NITOSI_RADII, NITOSI_TYPOGRAPHY } from '../theme/tokens';
import { ApiRequestError, riderApi } from '../lib/api';
import { startGoogleOAuthFlow } from '../lib/authClient';
import { BACK_PRIORITY, useHardwareBackHandler } from '../navigation/hardwareBack';
import { useNotify } from '../notifications';
import { GoogleMarkIcon, NitosiRiderLogo } from '../components/NitosiRiderLogo';
import { FormField } from '../components/FormField';
import { EmailOtpVerificationCard, PasswordResetFlow } from '../components/AuthOtpFlows';

interface AuthScreenProps {
  onSignedIn: () => Promise<void>;
  onNavigateRegister: () => void;
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function AuthScreen({
  onSignedIn,
  onNavigateRegister,
}: AuthScreenProps) {
  const notify = useNotify();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [emailError, setEmailError] = useState<string | null>(null);
  const [passwordError, setPasswordError] = useState<string | null>(null);
  const [loadingMode, setLoadingMode] = useState<'EMAIL' | 'GOOGLE' | null>(null);
  const [authView, setAuthView] = useState<'LOGIN' | 'FORGOT_PASSWORD' | 'VERIFY_EMAIL'>('LOGIN');
  const [pendingVerifyEmail, setPendingVerifyEmail] = useState('');
  const [pendingVerifyCooldown, setPendingVerifyCooldown] = useState(45);

  const passwordRef = useRef<TextInput>(null);
  const fadeAnim = useRef(new Animated.Value(0.94)).current;
  const slideAnim = useRef(new Animated.Value(6)).current;

  useEffect(() => {
    Animated.parallel([
      Animated.timing(fadeAnim, { toValue: 1, duration: 180, useNativeDriver: true }),
      Animated.timing(slideAnim, { toValue: 0, duration: 180, useNativeDriver: true }),
    ]).start();
  }, [fadeAnim, slideAnim]);

  useHardwareBackHandler(
    () => {
      if (authView !== 'LOGIN') {
        setAuthView('LOGIN');
        return true;
      }
      return false;
    },
    { enabled: authView !== 'LOGIN', priority: BACK_PRIORITY.SCREEN },
  );

  const busy = loadingMode !== null;

  const validate = (): boolean => {
    let valid = true;
    const trimmedEmail = email.trim();

    if (!trimmedEmail) {
      setEmailError('Enter your rider email address.');
      valid = false;
    } else if (!EMAIL_PATTERN.test(trimmedEmail)) {
      setEmailError('Enter a valid email address.');
      valid = false;
    } else {
      setEmailError(null);
    }

    if (!password) {
      setPasswordError('Enter your password.');
      valid = false;
    } else {
      setPasswordError(null);
    }

    return valid;
  };

  const handlePasswordLogin = async () => {
    Keyboard.dismiss();
    notify.dismissByKey('auth-login-error');

    if (!validate()) return;

    setLoadingMode('EMAIL');
    try {
      await notify.promise(
        async () => {
          await riderApi.login(email.trim(), password);
          await onSignedIn();
        },
        {
          loading: 'Signing in…',
          success: 'Signed in to Nítòsí Rider.',
          error: (err) => {
            if (err instanceof ApiRequestError && err.code === 'EMAIL_NOT_VERIFIED') {
              return {
                message: 'Verify your email address to activate your rider account.',
              };
            }
            const isNetworkErr =
              err instanceof ApiRequestError &&
              (err.status === 0 || err.status === 408 || err.status >= 500);
            return {
              message:
                err instanceof Error
                  ? err.message
                  : 'Unable to sign in. Check your credentials and try again.',
              action: isNetworkErr
                ? {
                    label: 'Retry',
                    onPress: () => {
                      handlePasswordLogin().catch(() => {});
                    },
                  }
                : undefined,
            };
          },
        },
        {
          dedupeKey: 'auth-login',
          fallbackErrorMessage: 'Unable to sign in. Check your credentials and try again.',
        },
      );
    } catch (err) {
      if (
        err instanceof ApiRequestError &&
        (err.code === 'EMAIL_NOT_VERIFIED' || err.meta?.requiresEmailVerification)
      ) {
        const targetEmail =
          typeof err.meta?.email === 'string' && err.meta.email.trim()
            ? err.meta.email.trim()
            : email.trim().toLowerCase();
        const cooldownSec =
          typeof err.meta?.resendCooldownSeconds === 'number'
            ? err.meta.resendCooldownSeconds
            : 45;
        setPendingVerifyEmail(targetEmail);
        setPendingVerifyCooldown(cooldownSec);
        setAuthView('VERIFY_EMAIL');
      }
    } finally {
      setLoadingMode(null);
    }
  };

  const handleGoogleLogin = async () => {
    Keyboard.dismiss();
    setEmailError(null);
    setPasswordError(null);
    notify.dismissByKey('auth-login-error');

    setLoadingMode('GOOGLE');
    try {
      const outcome = await notify.promise(
        async () => {
          const result = await startGoogleOAuthFlow();
          if (result.ok) {
            await onSignedIn();
          }
          return result;
        },
        {
          loading: 'Signing in with Google…',
          isAppError: (res) => {
            if (!res.ok) {
              const msg = res.error || 'Google sign-in did not complete.';
              if (/cancelled/i.test(msg)) return false;
              return msg;
            }
            return false;
          },
          success: (res) => (res.ok ? 'Signed in with Google.' : null),
          error: (err) => ({
            message: err instanceof Error ? err.message : 'Google sign-in could not be completed.',
          }),
        },
        {
          dedupeKey: 'auth-login',
          fallbackErrorMessage: 'Google sign-in could not be completed.',
        },
      );

      if (!outcome.ok && /cancelled/i.test(outcome.error || '')) {
        notify.info(outcome.error || 'Google sign-in cancelled.', {
          dedupeKey: 'auth-google-cancel',
        });
      }
    } catch {
      // Handled visually via notify.promise
    } finally {
      setLoadingMode(null);
    }
  };

  return (
    <KeyboardAvoidingView
      style={styles.root}
      behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
    >
      <TouchableWithoutFeedback onPress={Keyboard.dismiss} accessible={false}>
        <ScrollView
          contentContainerStyle={styles.scrollContent}
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
        >
          <Animated.View
            style={[
              styles.inner,
              { opacity: fadeAnim, transform: [{ translateY: slideAnim }] },
            ]}
          >
            <View style={styles.brandHeader}>
              <NitosiRiderLogo size="lg" layout="horizontal" showSubtitle />
            </View>

            <View style={styles.heroBlock}>
              <Text style={styles.eyebrow}>COURIER DISPATCH</Text>
              <Text style={styles.heading}>Sign in to ride</Text>
              <Text style={styles.supporting}>
                Access live Osogbo delivery offers, route navigation, and earnings from your courier account.
              </Text>
            </View>

            <View style={styles.formSurface}>
              {authView === 'FORGOT_PASSWORD' ? (
                <PasswordResetFlow
                  initialEmail={email.trim()}
                  onBackToLogin={() => setAuthView('LOGIN')}
                />
              ) : authView === 'VERIFY_EMAIL' ? (
                <EmailOtpVerificationCard
                  email={pendingVerifyEmail}
                  initialCooldownSeconds={pendingVerifyCooldown}
                  subtitle={`Enter the 6-digit verification code sent to ${pendingVerifyEmail} to activate your rider account.`}
                  onVerified={async () => {
                    notify.success('Email verified. Signing you in…', {
                      dedupeKey: 'auth-login',
                    });
                    await onSignedIn();
                  }}
                  onBack={() => setAuthView('LOGIN')}
                />
              ) : (
                <>
              <FormField
                label="Email Address"
                placeholder="rider@nitosi.ng"
                keyboardType="email-address"
                autoCapitalize="none"
                autoCorrect={false}
                autoComplete="email"
                textContentType="emailAddress"
                returnKeyType="next"
                blurOnSubmit={false}
                editable={!busy}
                value={email}
                onChangeText={(text) => {
                  setEmail(text);
                  if (emailError) setEmailError(null);
                }}
                onSubmitEditing={() => passwordRef.current?.focus()}
                error={emailError}
                leftIcon={<Mail size={18} color={NITOSI_COLORS.muted} strokeWidth={1.9} />}
              />

              <FormField
                ref={passwordRef}
                label="Password"
                placeholder="Enter your password"
                isPassword
                autoCapitalize="none"
                autoCorrect={false}
                autoComplete="password"
                textContentType="password"
                returnKeyType="done"
                editable={!busy}
                value={password}
                onChangeText={(text) => {
                  setPassword(text);
                  if (passwordError) setPasswordError(null);
                }}
                onSubmitEditing={handlePasswordLogin}
                error={passwordError}
                leftIcon={<Lock size={18} color={NITOSI_COLORS.muted} strokeWidth={1.9} />}
              />

              <View style={styles.supportRow}>
                <TouchableOpacity
                  onPress={() => {
                    notify.dismissByKey('auth-login-error');
                    setAuthView('FORGOT_PASSWORD');
                  }}
                  disabled={busy}
                  style={styles.troubleTrigger}
                  hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                  accessibilityRole="button"
                  accessibilityLabel="Reset forgotten password"
                >
                  <HelpCircle size={15} color={NITOSI_COLORS.terracottaDark} strokeWidth={1.9} />
                  <Text style={styles.troubleText}>Forgot password?</Text>
                </TouchableOpacity>
              </View>

              <TouchableOpacity
                style={[styles.primaryBtn, busy && styles.btnDisabled]}
                onPress={handlePasswordLogin}
                disabled={busy}
                activeOpacity={0.86}
                accessibilityRole="button"
                accessibilityLabel="Sign in to rider account"
              >
                {loadingMode === 'EMAIL' ? (
                  <ActivityIndicator color={NITOSI_COLORS.bone} />
                ) : (
                  <View style={styles.primaryBtnContent}>
                    <Text style={styles.primaryBtnText}>Sign In</Text>
                    <ArrowRight size={18} color={NITOSI_COLORS.bone} />
                  </View>
                )}
              </TouchableOpacity>

              <View style={styles.dividerRow}>
                <View style={styles.dividerLine} />
                <Text style={styles.dividerText}>or</Text>
                <View style={styles.dividerLine} />
              </View>

              <TouchableOpacity
                style={[styles.googleBtn, busy && styles.btnDisabled]}
                onPress={handleGoogleLogin}
                disabled={busy}
                activeOpacity={0.85}
                accessibilityRole="button"
                accessibilityLabel="Continue with Google"
              >
                {loadingMode === 'GOOGLE' ? (
                  <ActivityIndicator color={NITOSI_COLORS.obsidian} />
                ) : (
                  <View style={styles.googleBtnContent}>
                    <GoogleMarkIcon size={19} />
                    <Text style={styles.googleBtnText}>Continue with Google</Text>
                  </View>
                )}
              </TouchableOpacity>
                </>
              )}
            </View>

            <View style={styles.footer}>
              <Text style={styles.footerLabel}>New to Nítòsí Rider?</Text>
              <TouchableOpacity
                onPress={() => {
                  notify.dismissByKey('auth-login-error');
                  onNavigateRegister();
                }}
                disabled={busy}
                style={styles.footerActionBtn}
                hitSlop={{ top: 10, bottom: 10, left: 8, right: 8 }}
                accessibilityRole="button"
              >
                <Text style={styles.footerAction}>Apply as a Rider</Text>
              </TouchableOpacity>
            </View>
          </Animated.View>
        </ScrollView>
      </TouchableWithoutFeedback>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: NITOSI_COLORS.bone,
  },
  scrollContent: {
    flexGrow: 1,
    justifyContent: 'space-between',
    paddingHorizontal: 22,
    paddingTop: 24,
    paddingBottom: 28,
  },
  inner: {
    flexGrow: 1,
    justifyContent: 'center',
    maxWidth: 460,
    width: '100%',
    alignSelf: 'center',
  },
  brandHeader: {
    marginBottom: 26,
  },
  heroBlock: {
    marginBottom: 20,
  },
  eyebrow: {
    ...NITOSI_TYPOGRAPHY.eyebrow,
    marginBottom: 6,
  },
  heading: {
    ...NITOSI_TYPOGRAPHY.titleHero,
    fontSize: 29,
    lineHeight: 35,
    marginBottom: 8,
  },
  supporting: {
    ...NITOSI_TYPOGRAPHY.body,
    fontSize: 15,
    lineHeight: 22,
  },
  formSurface: {
    backgroundColor: NITOSI_COLORS.boneElevated,
    borderWidth: 1,
    borderColor: NITOSI_COLORS.boneBorder,
    borderRadius: NITOSI_RADII.lg,
    padding: 20,
  },
  supportRow: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    marginTop: -4,
    marginBottom: 14,
  },
  troubleTrigger: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    minHeight: 36,
  },
  troubleText: {
    fontFamily: NITOSI_FONTS.medium,
    fontSize: 13,
    fontWeight: '600',
    color: NITOSI_COLORS.terracottaDark,
  },
  troubleBox: {
    backgroundColor: NITOSI_COLORS.white,
    borderWidth: 1,
    borderColor: NITOSI_COLORS.boneBorder,
    borderRadius: NITOSI_RADII.sm,
    padding: 12,
    marginBottom: 16,
  },
  troubleBody: {
    fontFamily: NITOSI_FONTS.regular,
    fontSize: 12.5,
    lineHeight: 18,
    color: NITOSI_COLORS.charcoal,
  },
  primaryBtn: {
    minHeight: 52,
    backgroundColor: NITOSI_COLORS.obsidian,
    borderRadius: NITOSI_RADII.md,
    justifyContent: 'center',
    alignItems: 'center',
    paddingHorizontal: 18,
  },
  primaryBtnContent: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  primaryBtnText: {
    fontFamily: NITOSI_FONTS.medium,
    fontSize: 15.5,
    fontWeight: '600',
    color: NITOSI_COLORS.bone,
    letterSpacing: 0.1,
  },
  btnDisabled: {
    opacity: 0.6,
  },
  dividerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    marginVertical: 15,
    gap: 12,
  },
  dividerLine: {
    flex: 1,
    height: 1,
    backgroundColor: NITOSI_COLORS.boneBorder,
  },
  dividerText: {
    fontFamily: NITOSI_FONTS.medium,
    fontSize: 11.5,
    fontWeight: '600',
    color: NITOSI_COLORS.muted,
    textTransform: 'uppercase',
    letterSpacing: 1,
  },
  googleBtn: {
    minHeight: 50,
    backgroundColor: NITOSI_COLORS.white,
    borderWidth: 1,
    borderColor: NITOSI_COLORS.borderStrong,
    borderRadius: NITOSI_RADII.md,
    justifyContent: 'center',
    alignItems: 'center',
    paddingHorizontal: 16,
  },
  googleBtnContent: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  googleBtnText: {
    fontFamily: NITOSI_FONTS.medium,
    fontSize: 15,
    fontWeight: '600',
    color: NITOSI_COLORS.obsidian,
  },
  footer: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    flexWrap: 'wrap',
    gap: 6,
    marginTop: 24,
    paddingTop: 8,
  },
  footerLabel: {
    fontFamily: NITOSI_FONTS.regular,
    fontSize: 14,
    color: NITOSI_COLORS.charcoal,
  },
  footerActionBtn: {
    minHeight: 40,
    justifyContent: 'center',
  },
  footerAction: {
    fontFamily: NITOSI_FONTS.medium,
    fontSize: 14,
    fontWeight: '700',
    color: NITOSI_COLORS.terracottaDark,
  },
});
