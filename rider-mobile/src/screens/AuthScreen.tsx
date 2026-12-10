import React, { useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Animated,
  BackHandler,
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
import { AlertCircle, ArrowRight, HelpCircle, Lock, Mail } from 'lucide-react-native';
import { NITOSI_COLORS, NITOSI_RADII } from '../theme/tokens';
import { riderApi } from '../lib/api';
import { startGoogleOAuthFlow } from '../lib/authClient';
import { GoogleMarkIcon, NitosiRiderLogo } from '../components/NitosiRiderLogo';
import { FormField } from '../components/FormField';

interface AuthScreenProps {
  externalNotice?: string | null;
  onClearExternalNotice?: () => void;
  onSignedIn: () => Promise<void>;
  onNavigateRegister: () => void;
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function AuthScreen({
  externalNotice,
  onClearExternalNotice,
  onSignedIn,
  onNavigateRegister,
}: AuthScreenProps) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [emailError, setEmailError] = useState<string | null>(null);
  const [passwordError, setPasswordError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [loadingMode, setLoadingMode] = useState<'EMAIL' | 'GOOGLE' | null>(null);
  const [troubleOpen, setTroubleOpen] = useState(false);

  const passwordRef = useRef<TextInput>(null);
  const fadeAnim = useRef(new Animated.Value(0)).current;
  const slideAnim = useRef(new Animated.Value(12)).current;

  useEffect(() => {
    Animated.parallel([
      Animated.timing(fadeAnim, { toValue: 1, duration: 240, useNativeDriver: true }),
      Animated.timing(slideAnim, { toValue: 0, duration: 240, useNativeDriver: true }),
    ]).start();
  }, [fadeAnim, slideAnim]);

  useEffect(() => {
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      if (troubleOpen) {
        setTroubleOpen(false);
        return true;
      }
      return false;
    });
    return () => sub.remove();
  }, [troubleOpen]);

  const busy = loadingMode !== null;
  const activeBanner = formError || externalNotice || null;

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
    setFormError(null);
    onClearExternalNotice?.();

    if (!validate()) return;

    setLoadingMode('EMAIL');
    try {
      await riderApi.login(email.trim(), password);
      await onSignedIn();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Unable to sign in. Check your credentials and try again.');
    } finally {
      setLoadingMode(null);
    }
  };

  const handleGoogleLogin = async () => {
    Keyboard.dismiss();
    setFormError(null);
    setEmailError(null);
    setPasswordError(null);
    onClearExternalNotice?.();

    setLoadingMode('GOOGLE');
    try {
      const outcome = await startGoogleOAuthFlow();
      if (!outcome.ok) {
        setFormError(outcome.error || 'Google sign-in did not complete.');
      } else {
        await onSignedIn();
      }
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Google sign-in could not be completed.');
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
              <NitosiRiderLogo size="lg" showSubtitle />
            </View>

            <View style={styles.heroBlock}>
              <Text style={styles.eyebrow}>COURIER DISPATCH</Text>
              <Text style={styles.heading}>Sign in to ride</Text>
              <Text style={styles.supporting}>
                Access live Osogbo delivery offers, route navigation, and earnings from your courier account.
              </Text>
            </View>

            {activeBanner ? (
              <View style={styles.bannerError} accessibilityRole="alert">
                <AlertCircle size={18} color={NITOSI_COLORS.red} style={styles.bannerIcon} />
                <Text style={styles.bannerErrorText}>{activeBanner}</Text>
              </View>
            ) : null}

            <View style={styles.formSurface}>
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
                  if (formError) setFormError(null);
                }}
                onSubmitEditing={() => passwordRef.current?.focus()}
                error={emailError}
                leftIcon={<Mail size={18} color={NITOSI_COLORS.muted} />}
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
                  if (formError) setFormError(null);
                }}
                onSubmitEditing={handlePasswordLogin}
                error={passwordError}
                leftIcon={<Lock size={18} color={NITOSI_COLORS.muted} />}
              />

              <View style={styles.supportRow}>
                <TouchableOpacity
                  onPress={() => setTroubleOpen((prev) => !prev)}
                  style={styles.troubleTrigger}
                  hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                  accessibilityRole="button"
                >
                  <HelpCircle size={15} color={NITOSI_COLORS.terracottaDark} />
                  <Text style={styles.troubleText}>Having trouble signing in?</Text>
                </TouchableOpacity>
              </View>

              {troubleOpen ? (
                <View style={styles.troubleBox}>
                  <Text style={styles.troubleBody}>
                    Password resets for active courier accounts are verified directly by Nítòsí Osogbo Dispatch Operations. Contact your station coordinator or sign in with the Google account linked to your rider profile.
                  </Text>
                </View>
              ) : null}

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
            </View>

            <View style={styles.footer}>
              <Text style={styles.footerLabel}>New to Nítòsí Rider?</Text>
              <TouchableOpacity
                onPress={() => {
                  onClearExternalNotice?.();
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
    paddingTop: 28,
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
    marginBottom: 28,
  },
  heroBlock: {
    marginBottom: 22,
  },
  eyebrow: {
    fontSize: 11,
    fontWeight: '800',
    letterSpacing: 1.6,
    color: NITOSI_COLORS.terracottaDark,
    marginBottom: 8,
  },
  heading: {
    fontSize: 31,
    lineHeight: 37,
    fontWeight: '800',
    letterSpacing: -0.7,
    color: NITOSI_COLORS.obsidian,
    marginBottom: 8,
  },
  supporting: {
    fontSize: 15,
    lineHeight: 22,
    color: NITOSI_COLORS.charcoal,
  },
  bannerError: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    backgroundColor: NITOSI_COLORS.redBg,
    borderWidth: 1,
    borderColor: 'rgba(184, 51, 42, 0.35)',
    borderRadius: NITOSI_RADII.md,
    padding: 13,
    marginBottom: 16,
  },
  bannerIcon: {
    marginTop: 1,
    marginRight: 9,
  },
  bannerErrorText: {
    flex: 1,
    fontSize: 13,
    lineHeight: 19,
    fontWeight: '600',
    color: NITOSI_COLORS.red,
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
    marginTop: -6,
    marginBottom: 14,
  },
  troubleTrigger: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    minHeight: 32,
  },
  troubleText: {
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
    fontSize: 12.5,
    lineHeight: 18,
    color: NITOSI_COLORS.charcoal,
  },
  primaryBtn: {
    minHeight: 54,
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
    fontSize: 16,
    fontWeight: '700',
    color: NITOSI_COLORS.bone,
    letterSpacing: 0.1,
  },
  btnDisabled: {
    opacity: 0.6,
  },
  dividerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    marginVertical: 16,
    gap: 12,
  },
  dividerLine: {
    flex: 1,
    height: 1,
    backgroundColor: NITOSI_COLORS.boneBorder,
  },
  dividerText: {
    fontSize: 12,
    fontWeight: '600',
    color: NITOSI_COLORS.muted,
    textTransform: 'uppercase',
    letterSpacing: 1,
  },
  googleBtn: {
    minHeight: 52,
    backgroundColor: NITOSI_COLORS.white,
    borderWidth: 1.5,
    borderColor: NITOSI_COLORS.boneBorder,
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
    fontSize: 15,
    fontWeight: '700',
    color: NITOSI_COLORS.obsidian,
  },
  footer: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    flexWrap: 'wrap',
    gap: 6,
    marginTop: 26,
    paddingTop: 8,
  },
  footerLabel: {
    fontSize: 14,
    color: NITOSI_COLORS.charcoal,
  },
  footerActionBtn: {
    minHeight: 36,
    justifyContent: 'center',
  },
  footerAction: {
    fontSize: 14,
    fontWeight: '800',
    color: NITOSI_COLORS.terracottaDark,
  },
});
