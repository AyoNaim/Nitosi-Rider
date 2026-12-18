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
import {
  ArrowLeft,
  ArrowRight,
  Bike,
  CheckCircle2,
  Lock,
  Mail,
  Phone,
  ShieldCheck,
  User,
} from 'lucide-react-native';
import { NITOSI_COLORS, NITOSI_FONTS, NITOSI_RADII, NITOSI_TYPOGRAPHY } from '../theme/tokens';
import { ApiRequestError, riderApi } from '../lib/api';
import { BACK_PRIORITY, useHardwareBackHandler } from '../navigation/hardwareBack';
import { useNotify } from '../notifications';
import { NitosiRiderLogo } from '../components/NitosiRiderLogo';
import { FormField } from '../components/FormField';
import { EmailOtpVerificationCard } from '../components/AuthOtpFlows';
import { VehiclePhotoUploader, type SelectedVehiclePhoto } from '../components/VehiclePhotoUploader';

interface RegistrationScreenProps {
  onRegistered: () => Promise<void>;
  onBackToLogin: () => void;
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function RegistrationScreen({ onRegistered, onBackToLogin }: RegistrationScreenProps) {
  const notify = useNotify();
  const [step, setStep] = useState<1 | 2 | 3>(1);

  // Minimal required onboarding details
  const [fullName, setFullName] = useState('');
  const [phone, setPhone] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');

  // Mandatory vehicle photograph
  const [selectedPhoto, setSelectedPhoto] = useState<SelectedVehiclePhoto | null>(null);

  // Field-level & submission states
  const [fieldErrors, setFieldErrors] = useState<{
    fullName?: string;
    phone?: string;
    email?: string;
    password?: string;
  }>({});
  const [uploadFailed, setUploadFailed] = useState(false);

  const [submitting, setSubmitting] = useState(false);
  const [uploadProgress, setUploadProgress] = useState(0);
  const [phaseLabel, setPhaseLabel] = useState('');
  const [verifyEmail, setVerifyEmail] = useState('');
  const [verifyCooldown, setVerifyCooldown] = useState(45);

  // Tracks completed steps so retries resume without duplicating account creation or photo uploads
  const accountCreatedRef = useRef(false);
  const [accountCreated, setAccountCreated] = useState(false);
  const emailVerifiedRef = useRef(false);
  const uploadedPhotoUriRef = useRef<string | null>(null);
  const uploadIdempotencyKeyRef = useRef<string>(`upload-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`);

  const phoneRef = useRef<TextInput>(null);
  const emailRef = useRef<TextInput>(null);
  const passwordRef = useRef<TextInput>(null);
  const progressAnim = useRef(new Animated.Value(0.33)).current;

  useEffect(() => {
    Animated.timing(progressAnim, {
      toValue: step === 1 ? 0.33 : step === 2 ? 0.66 : 1,
      duration: 220,
      useNativeDriver: false,
    }).start();
  }, [step, progressAnim]);

  const handleBackNavigation = () => {
    if (submitting) return true;
    if (step === 3) {
      onBackToLogin();
      return true;
    }
    if (step === 2 && !accountCreated) {
      notify.dismissByKey('reg-submit-error');
      setStep(1);
      return true;
    }
    onBackToLogin();
    return true;
  };

  useHardwareBackHandler(handleBackNavigation, { priority: BACK_PRIORITY.SCREEN });

  const validateStepOne = (): boolean => {
    const nextErrors: typeof fieldErrors = {};
    const trimmedName = fullName.trim();
    const normalizedPhone = phone.trim().replace(/\s+/g, ' ');
    const digitsPhone = normalizedPhone.replace(/[^\d]/g, '');
    const trimmedEmail = email.trim();

    if (trimmedName.length < 2) {
      nextErrors.fullName = 'Enter your full legal name (at least 2 characters).';
    } else if (trimmedName.length > 100) {
      nextErrors.fullName = 'Full name must be 100 characters or fewer.';
    }
    if (digitsPhone.length < 10 || digitsPhone.length > 15 || normalizedPhone.length > 24) {
      nextErrors.phone = 'Enter a valid Nigerian phone number (10–15 digits).';
    }
    if (!trimmedEmail || !EMAIL_PATTERN.test(trimmedEmail) || trimmedEmail.length > 160) {
      nextErrors.email = 'Enter a valid email address.';
    }
    if (password.length < 8) {
      nextErrors.password = 'Password must be at least 8 characters.';
    } else if (password.length > 128) {
      nextErrors.password = 'Password must be 128 characters or fewer.';
    }

    setFieldErrors(nextErrors);
    return Object.keys(nextErrors).length === 0;
  };

  const handleContinueToPhoto = () => {
    Keyboard.dismiss();
    notify.dismissByKey('reg-submit-error');
    if (!validateStepOne()) return;
    setStep(2);
  };

  const finalizePhotoUploadAndSubmit = async () => {
    if (!selectedPhoto) {
      await onRegistered();
      return;
    }
    setUploadFailed(false);
    setSubmitting(true);
    setUploadProgress(0.2);
    try {
      await notify.promise(
        async () => {
          if (uploadedPhotoUriRef.current !== selectedPhoto.uri) {
            setPhaseLabel('Uploading vehicle photograph...');
            setUploadProgress(0.22);
            await riderApi.uploadVehiclePhotoFromUri(
              selectedPhoto.uri,
              selectedPhoto.mimeType,
              selectedPhoto.filename,
              (fraction) => setUploadProgress(Math.max(0.22, Math.min(0.92, fraction))),
              uploadIdempotencyKeyRef.current,
            );
            uploadedPhotoUriRef.current = selectedPhoto.uri;
          }

          setPhaseLabel('Submitting application for verification...');
          setUploadProgress(0.96);
          await riderApi.submitVerification();
          setUploadProgress(1);
          await onRegistered();
        },
        {
          loading: 'Uploading motorcycle photo…',
          success: 'Application submitted for verification.',
          error: (err) => ({
            message:
              err instanceof Error
                ? err.message
                : 'Could not upload your motorcycle photo. Check your connection and retry.',
            action: {
              label: 'Retry',
              onPress: () => {
                finalizePhotoUploadAndSubmit().catch(() => {});
              },
            },
          }),
        },
        {
          dedupeKey: 'reg-submit',
          fallbackErrorMessage: 'Could not complete your application. Check your connection and try again.',
        },
      );
    } catch {
      setUploadFailed(true);
      setStep(2);
    } finally {
      setSubmitting(false);
      setPhaseLabel('');
    }
  };

  const handleSubmitApplication = async () => {
    if (submitting) return;
    Keyboard.dismiss();
    notify.dismissByKey('reg-submit-error');
    notify.dismissByKey('reg-photo-error');

    if (!selectedPhoto) {
      notify.warning('Add a clear photograph of your delivery motorcycle before submitting.', {
        dedupeKey: 'reg-photo-error',
      });
      return;
    }

    if (accountCreatedRef.current && emailVerifiedRef.current) {
      await finalizePhotoUploadAndSubmit();
      return;
    }

    setUploadFailed(false);
    setSubmitting(true);
    setUploadProgress(0.08);
    try {
      const registerOutcome = await notify.promise(
        async () => {
          setPhaseLabel('Creating your courier profile...');
          return riderApi.registerRider({
            fullName: fullName.trim(),
            email: email.trim(),
            phone: phone.trim().replace(/\s+/g, ' '),
            password,
          });
        },
        {
          loading: 'Creating your rider account…',
          success: (res) =>
            'requiresEmailVerification' in res && res.requiresEmailVerification
              ? 'Verification code sent to your email.'
              : 'Rider account created.',
          error: (err) => {
            if (err instanceof ApiRequestError) {
              if (err.status === 409) {
                return {
                  message:
                    err.message ||
                    'An account with this email already exists. Sign in with your existing password or Google account.',
                  action: { label: 'Sign In', onPress: onBackToLogin },
                };
              }
              if (
                err.status === 413 ||
                err.code === 'UNSUPPORTED_IMAGE_FORMAT' ||
                err.code === 'MIME_MISMATCH' ||
                err.code === 'EMPTY_FILE'
              ) {
                return { message: err.message };
              }
            }
            return {
              message:
                err instanceof Error
                  ? err.message
                  : 'Could not complete your application. Check your connection and try again.',
              action: {
                label: 'Retry',
                onPress: () => {
                  handleSubmitApplication().catch(() => {});
                },
              },
            };
          },
        },
        {
          dedupeKey: 'reg-submit',
          fallbackErrorMessage: 'Could not complete your application. Check your connection and try again.',
        },
      );

      accountCreatedRef.current = true;
      setAccountCreated(true);

      if (
        'requiresEmailVerification' in registerOutcome &&
        registerOutcome.requiresEmailVerification
      ) {
        setVerifyEmail(registerOutcome.email || email.trim().toLowerCase());
        setVerifyCooldown(registerOutcome.resendCooldownSeconds ?? 45);
        setStep(3);
        return;
      }

      emailVerifiedRef.current = true;
      await finalizePhotoUploadAndSubmit();
    } catch {
      setUploadFailed(true);
    } finally {
      setSubmitting(false);
      setPhaseLabel('');
    }
  };

  const progressWidth = progressAnim.interpolate({
    inputRange: [0, 1],
    outputRange: ['0%', '100%'],
  });

  return (
    <KeyboardAvoidingView
      style={styles.root}
      behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
    >
      {/* Clean top bar with accessible Back control and step indicator */}
      <View style={styles.topBar}>
        <TouchableOpacity
          onPress={handleBackNavigation}
          disabled={submitting}
          style={styles.backBtn}
          hitSlop={{ top: 10, bottom: 10, left: 10, right: 12 }}
          accessibilityRole="button"
          accessibilityLabel={step === 2 && !accountCreated ? 'Back to details' : 'Back to sign in'}
        >
          <ArrowLeft size={20} color={NITOSI_COLORS.obsidian} />
          <Text style={styles.backLabel}>
            {step === 2 && !accountCreated ? 'Details' : 'Sign In'}
          </Text>
        </TouchableOpacity>

        <Text style={styles.stepLabel}>Step {step} of 3</Text>
      </View>

      <View style={styles.progressTrack}>
        <Animated.View style={[styles.progressFill, { width: progressWidth }]} />
      </View>

      <TouchableWithoutFeedback onPress={Keyboard.dismiss} accessible={false}>
        <ScrollView
          contentContainerStyle={styles.scrollContent}
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
        >
          <View style={styles.inner}>
            <View style={styles.logoWrap}>
              <NitosiRiderLogo size="sm" />
            </View>

            {step === 1 ? (
              <View>
                <View style={styles.headerBlock}>
                  <Text style={styles.heading}>Apply to deliver</Text>
                  <Text style={styles.subtitle}>
                    Enter your basic details to get started. Next, take or attach a photo of your delivery motorcycle.
                  </Text>
                </View>

                <View style={styles.formSurface}>
                  <FormField
                    label="Full Name"
                    placeholder="e.g. Adekunle Yusuf"
                    autoCapitalize="words"
                    autoComplete="name"
                    textContentType="name"
                    returnKeyType="next"
                    blurOnSubmit={false}
                    editable={!accountCreated}
                    value={fullName}
                    onChangeText={(text) => {
                      setFullName(text);
                      if (fieldErrors.fullName) setFieldErrors((p) => ({ ...p, fullName: undefined }));
                    }}
                    onSubmitEditing={() => phoneRef.current?.focus()}
                    error={fieldErrors.fullName}
                    leftIcon={<User size={18} color={NITOSI_COLORS.muted} />}
                  />

                  <FormField
                    ref={phoneRef}
                    label="Phone Number"
                    placeholder="0803 123 4567"
                    keyboardType="phone-pad"
                    autoComplete="tel"
                    textContentType="telephoneNumber"
                    returnKeyType="next"
                    blurOnSubmit={false}
                    editable={!accountCreated}
                    value={phone}
                    onChangeText={(text) => {
                      setPhone(text);
                      if (fieldErrors.phone) setFieldErrors((p) => ({ ...p, phone: undefined }));
                    }}
                    onSubmitEditing={() => emailRef.current?.focus()}
                    error={fieldErrors.phone}
                    leftIcon={<Phone size={18} color={NITOSI_COLORS.muted} />}
                  />

                  <FormField
                    ref={emailRef}
                    label="Email Address"
                    placeholder="rider@nitosi.ng"
                    keyboardType="email-address"
                    autoCapitalize="none"
                    autoCorrect={false}
                    autoComplete="email"
                    textContentType="emailAddress"
                    returnKeyType="next"
                    blurOnSubmit={false}
                    editable={!accountCreated}
                    value={email}
                    onChangeText={(text) => {
                      setEmail(text);
                      if (fieldErrors.email) setFieldErrors((p) => ({ ...p, email: undefined }));
                    }}
                    onSubmitEditing={() => passwordRef.current?.focus()}
                    error={fieldErrors.email}
                    leftIcon={<Mail size={18} color={NITOSI_COLORS.muted} />}
                  />

                  <FormField
                    ref={passwordRef}
                    label="Password"
                    placeholder="Minimum 8 characters"
                    isPassword
                    autoCapitalize="none"
                    autoCorrect={false}
                    autoComplete="password-new"
                    textContentType="newPassword"
                    returnKeyType="done"
                    editable={!accountCreated}
                    value={password}
                    onChangeText={(text) => {
                      setPassword(text);
                      if (fieldErrors.password) setFieldErrors((p) => ({ ...p, password: undefined }));
                    }}
                    onSubmitEditing={handleContinueToPhoto}
                    error={fieldErrors.password}
                    helperText="Use at least 8 characters to secure your rider account."
                    leftIcon={<Lock size={18} color={NITOSI_COLORS.muted} />}
                  />

                  <View style={styles.vehicleModeBlock}>
                    <Text style={styles.modeHeading}>Delivery Mode</Text>
                    <View style={styles.modeCard}>
                      <Bike size={19} color={NITOSI_COLORS.obsidian} strokeWidth={1.9} />
                      <View style={styles.modeCopy}>
                        <Text style={styles.modeTitle}>Motorcycle</Text>
                        <Text style={styles.modeSub}>Supported vehicle for Osogbo courier dispatch</Text>
                      </View>
                      <CheckCircle2 size={18} color={NITOSI_COLORS.sageDark} strokeWidth={2} />
                    </View>
                  </View>

                  <TouchableOpacity
                    style={styles.primaryBtn}
                    onPress={handleContinueToPhoto}
                    activeOpacity={0.86}
                    accessibilityRole="button"
                    accessibilityLabel="Continue to vehicle photograph"
                  >
                    <View style={styles.btnContent}>
                      <Text style={styles.primaryBtnText}>Continue to Vehicle Photo</Text>
                      <ArrowRight size={18} color={NITOSI_COLORS.bone} />
                    </View>
                  </TouchableOpacity>
                </View>
              </View>
            ) : step === 2 ? (
              <View>
                <View style={styles.headerBlock}>
                  <Text style={styles.heading}>Your delivery vehicle</Text>
                  <Text style={styles.subtitle}>
                    Upload a clear photo showing your motorcycle so Nítòsí operations can verify your rider application.
                  </Text>
                </View>

                <VehiclePhotoUploader
                  selectedPhoto={selectedPhoto}
                  uploading={submitting}
                  uploadProgress={uploadProgress}
                  uploadedConfirmed={Boolean(selectedPhoto && uploadedPhotoUriRef.current === selectedPhoto.uri)}
                  uploadFailed={uploadFailed}
                  disabled={submitting}
                  onPhotoSelected={(photo) => {
                    uploadedPhotoUriRef.current = null;
                    uploadIdempotencyKeyRef.current = `upload-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
                    setSelectedPhoto(photo);
                    setUploadFailed(false);
                    notify.dismissByKey('reg-photo-error');
                    notify.dismissByKey('reg-submit-error');
                  }}
                  onPhotoRemoved={() => {
                    uploadedPhotoUriRef.current = null;
                    uploadIdempotencyKeyRef.current = `upload-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
                    setSelectedPhoto(null);
                    setUploadFailed(false);
                    notify.dismissByKey('reg-photo-error');
                    notify.dismissByKey('reg-submit-error');
                  }}
                  onValidationError={(msg) => {
                    if (msg) {
                      notify.warning(msg, { dedupeKey: 'reg-photo-error' });
                    } else {
                      notify.dismissByKey('reg-photo-error');
                    }
                  }}
                />

                <View style={styles.trustNote}>
                  <ShieldCheck size={16} color={NITOSI_COLORS.sageDark} />
                  <Text style={styles.trustText}>
                    Your photo is stored privately and reviewed only by authorized Nítòsí administrators.
                  </Text>
                </View>

                <TouchableOpacity
                  style={[
                    styles.primaryBtn,
                    (!selectedPhoto || submitting) && styles.btnDisabled,
                  ]}
                  onPress={handleSubmitApplication}
                  disabled={!selectedPhoto || submitting}
                  activeOpacity={0.86}
                  accessibilityRole="button"
                  accessibilityLabel="Continue and verify email"
                >
                  {submitting ? (
                    <View style={styles.btnContent}>
                      <ActivityIndicator color={NITOSI_COLORS.bone} size="small" />
                      <Text style={styles.primaryBtnText}>
                        {phaseLabel || 'Submitting application...'}
                      </Text>
                    </View>
                  ) : (
                    <Text style={styles.primaryBtnText}>
                      {accountCreated && emailVerifiedRef.current
                        ? 'Retry Upload & Submit'
                        : 'Continue & Verify Email'}
                    </Text>
                  )}
                </TouchableOpacity>

                {!selectedPhoto ? (
                  <Text style={styles.photoRequiredHint}>
                    Select or capture a motorcycle photo above to continue.
                  </Text>
                ) : null}
              </View>
            ) : (
              <View style={styles.formSurface}>
                <EmailOtpVerificationCard
                  email={verifyEmail}
                  initialCooldownSeconds={verifyCooldown}
                  subtitle={`Enter the 6-digit code sent to ${verifyEmail} to verify your account and submit your motorcycle photo.`}
                  onVerified={async () => {
                    emailVerifiedRef.current = true;
                    await finalizePhotoUploadAndSubmit();
                  }}
                  onBack={onBackToLogin}
                />
              </View>
            )}

            <View style={styles.footer}>
              <Text style={styles.footerLabel}>Already have a rider account?</Text>
              <TouchableOpacity
                onPress={onBackToLogin}
                disabled={submitting}
                hitSlop={{ top: 10, bottom: 10, left: 8, right: 8 }}
                accessibilityRole="button"
              >
                <Text style={styles.footerAction}>Sign In</Text>
              </TouchableOpacity>
            </View>
          </View>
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
  topBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 20,
    paddingTop: 12,
    paddingBottom: 12,
  },
  backBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    minHeight: 40,
  },
  backLabel: {
    fontSize: 15,
    fontWeight: '700',
    color: NITOSI_COLORS.obsidian,
  },
  stepLabel: {
    fontSize: 12,
    fontWeight: '700',
    letterSpacing: 0.8,
    color: NITOSI_COLORS.terracottaDark,
    textTransform: 'uppercase',
  },
  progressTrack: {
    height: 3,
    backgroundColor: NITOSI_COLORS.boneBorder,
    width: '100%',
  },
  progressFill: {
    height: '100%',
    backgroundColor: NITOSI_COLORS.terracotta,
  },
  scrollContent: {
    flexGrow: 1,
    paddingHorizontal: 22,
    paddingTop: 20,
    paddingBottom: 32,
  },
  inner: {
    maxWidth: 460,
    width: '100%',
    alignSelf: 'center',
  },
  logoWrap: {
    marginBottom: 20,
  },
  headerBlock: {
    marginBottom: 20,
  },
  heading: {
    ...NITOSI_TYPOGRAPHY.titleHero,
    marginBottom: 8,
  },
  subtitle: {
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
  vehicleModeBlock: {
    marginTop: 4,
    marginBottom: 20,
  },
  modeHeading: {
    ...NITOSI_TYPOGRAPHY.label,
    marginBottom: 8,
  },
  modeCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    backgroundColor: NITOSI_COLORS.white,
    borderWidth: 1,
    borderColor: NITOSI_COLORS.borderStrong,
    borderRadius: NITOSI_RADII.md,
    paddingHorizontal: 14,
    paddingVertical: 13,
  },
  modeCopy: {
    flex: 1,
  },
  modeTitle: {
    fontFamily: NITOSI_FONTS.medium,
    fontSize: 14,
    fontWeight: '600',
    color: NITOSI_COLORS.obsidian,
  },
  modeSub: {
    fontFamily: NITOSI_FONTS.regular,
    fontSize: 12,
    color: NITOSI_COLORS.muted,
    marginTop: 1,
  },
  trustNote: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginTop: 16,
    marginBottom: 16,
    paddingHorizontal: 4,
  },
  trustText: {
    flex: 1,
    fontSize: 12.5,
    lineHeight: 17,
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
  btnDisabled: {
    opacity: 0.45,
  },
  btnContent: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  primaryBtnText: {
    fontSize: 15,
    fontWeight: '700',
    color: NITOSI_COLORS.bone,
  },
  photoRequiredHint: {
    marginTop: 10,
    fontSize: 12,
    fontWeight: '500',
    color: NITOSI_COLORS.muted,
    textAlign: 'center',
  },
  footer: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    marginTop: 26,
  },
  footerLabel: {
    fontSize: 14,
    color: NITOSI_COLORS.charcoal,
  },
  footerAction: {
    fontSize: 14,
    fontWeight: '800',
    color: NITOSI_COLORS.terracottaDark,
  },
});
