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
import {
  AlertCircle,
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
import { NITOSI_COLORS, NITOSI_RADII } from '../theme/tokens';
import { ApiRequestError, riderApi } from '../lib/api';
import { NitosiRiderLogo } from '../components/NitosiRiderLogo';
import { FormField } from '../components/FormField';
import { VehiclePhotoUploader, type SelectedVehiclePhoto } from '../components/VehiclePhotoUploader';

interface RegistrationScreenProps {
  onRegistered: () => Promise<void>;
  onBackToLogin: () => void;
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function RegistrationScreen({ onRegistered, onBackToLogin }: RegistrationScreenProps) {
  const [step, setStep] = useState<1 | 2>(1);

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
  const [photoError, setPhotoError] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [duplicateEmailHit, setDuplicateEmailHit] = useState(false);

  const [submitting, setSubmitting] = useState(false);
  const [uploadProgress, setUploadProgress] = useState(0);
  const [phaseLabel, setPhaseLabel] = useState('');

<<<<<<< HEAD
  // Tracks if the rider account was already created during a retryable upload step
  const accountCreatedRef = useRef(false);
  const [accountCreated, setAccountCreated] = useState(false);
=======
  // Tracks completed steps so retries resume without duplicating account creation or photo uploads
  const accountCreatedRef = useRef(false);
  const [accountCreated, setAccountCreated] = useState(false);
  const uploadedPhotoUriRef = useRef<string | null>(null);
  const uploadIdempotencyKeyRef = useRef<string>(`upload-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`);
>>>>>>> 0940e18 (fix: rider submit application error)

  const phoneRef = useRef<TextInput>(null);
  const emailRef = useRef<TextInput>(null);
  const passwordRef = useRef<TextInput>(null);
  const progressAnim = useRef(new Animated.Value(0.5)).current;

  useEffect(() => {
    Animated.timing(progressAnim, {
      toValue: step === 1 ? 0.5 : 1,
      duration: 220,
      useNativeDriver: false,
    }).start();
  }, [step, progressAnim]);

  const handleBackNavigation = () => {
    if (submitting) return true;
    if (step === 2 && !accountCreated) {
      setSubmitError(null);
      setStep(1);
      return true;
    }
    onBackToLogin();
    return true;
  };

  useEffect(() => {
    const sub = BackHandler.addEventListener('hardwareBackPress', handleBackNavigation);
    return () => sub.remove();
  });

  const validateStepOne = (): boolean => {
    const nextErrors: typeof fieldErrors = {};
    const trimmedName = fullName.trim();
    const digitsPhone = phone.replace(/[^\d+]/g, '');
    const trimmedEmail = email.trim();

    if (trimmedName.length < 2) {
      nextErrors.fullName = 'Enter your full legal name (at least 2 characters).';
    }
<<<<<<< HEAD
    if (digitsPhone.length < 7) {
      nextErrors.phone = 'Enter a valid Nigerian phone number.';
=======
    if (digitsPhone.length < 10) {
      nextErrors.phone = 'Enter a valid Nigerian phone number (at least 10 digits).';
>>>>>>> 0940e18 (fix: rider submit application error)
    }
    if (!trimmedEmail || !EMAIL_PATTERN.test(trimmedEmail)) {
      nextErrors.email = 'Enter a valid email address.';
    }
    if (password.length < 8) {
      nextErrors.password = 'Password must be at least 8 characters.';
    }

    setFieldErrors(nextErrors);
    return Object.keys(nextErrors).length === 0;
  };

  const handleContinueToPhoto = () => {
    Keyboard.dismiss();
    setSubmitError(null);
    setDuplicateEmailHit(false);
    if (!validateStepOne()) return;
    setStep(2);
  };

  const handleSubmitApplication = async () => {
    if (submitting) return;
    Keyboard.dismiss();
    setSubmitError(null);
    setDuplicateEmailHit(false);

    if (!selectedPhoto) {
      setPhotoError('Add a clear photograph of your delivery motorcycle before submitting.');
      return;
    }
    setPhotoError(null);

    setSubmitting(true);
    setUploadProgress(0.08);
    try {
      if (!accountCreatedRef.current) {
        setPhaseLabel('Creating your courier profile...');
        await riderApi.registerRider({
          fullName: fullName.trim(),
          email: email.trim(),
          phone: phone.trim(),
          password,
        });
        accountCreatedRef.current = true;
        setAccountCreated(true);
      }

<<<<<<< HEAD
      setPhaseLabel('Uploading vehicle photograph...');
      setUploadProgress(0.22);
      await riderApi.uploadVehiclePhotoFromUri(
        selectedPhoto.uri,
        selectedPhoto.mimeType,
        selectedPhoto.filename,
        (fraction) => setUploadProgress(Math.max(0.22, Math.min(0.92, fraction))),
      );
=======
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
>>>>>>> 0940e18 (fix: rider submit application error)

      setPhaseLabel('Submitting application for verification...');
      setUploadProgress(0.96);
      await riderApi.submitVerification();
      setUploadProgress(1);

      await onRegistered();
    } catch (err) {
<<<<<<< HEAD
      if (err instanceof ApiRequestError && err.status === 409) {
        setDuplicateEmailHit(true);
        setSubmitError(
          'An account with this email already exists. Sign in with your existing password or Google account.',
        );
=======
      if (err instanceof ApiRequestError) {
        if (err.status === 409) {
          setDuplicateEmailHit(true);
          setSubmitError(
            err.message ||
              'An account with this email already exists. Sign in with your existing password or Google account.',
          );
        } else if (err.status === 413 || err.code === 'UNSUPPORTED_IMAGE_FORMAT' || err.code === 'MIME_MISMATCH' || err.code === 'EMPTY_FILE') {
          setPhotoError(err.message);
        } else {
          setSubmitError(err.message);
        }
>>>>>>> 0940e18 (fix: rider submit application error)
      } else {
        setSubmitError(
          err instanceof Error
            ? err.message
            : 'Could not complete your application. Check your connection and try again.',
        );
      }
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

        <Text style={styles.stepLabel}>Step {step} of 2</Text>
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
                      <View style={styles.modeIconWrap}>
                        <Bike size={20} color={NITOSI_COLORS.terracottaDark} />
                      </View>
                      <View style={styles.modeCopy}>
                        <Text style={styles.modeTitle}>Motorcycle</Text>
                        <Text style={styles.modeSub}>Supported vehicle for Osogbo courier dispatch</Text>
                      </View>
                      <CheckCircle2 size={18} color={NITOSI_COLORS.sageDark} />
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
            ) : (
              <View>
                <View style={styles.headerBlock}>
                  <Text style={styles.heading}>Your delivery vehicle</Text>
                  <Text style={styles.subtitle}>
                    Upload a clear photo showing your motorcycle so Nítòsí operations can verify your rider application.
                  </Text>
                </View>

                {accountCreated ? (
                  <View style={styles.infoBanner}>
                    <CheckCircle2 size={17} color={NITOSI_COLORS.sageDark} />
                    <Text style={styles.infoBannerText}>
                      Your profile for {email.trim()} is ready. Upload your motorcycle photo below to finish submitting.
                    </Text>
                  </View>
                ) : null}

                <VehiclePhotoUploader
                  selectedPhoto={selectedPhoto}
                  uploading={submitting}
                  uploadProgress={uploadProgress}
<<<<<<< HEAD
                  error={photoError}
                  disabled={submitting}
                  onPhotoSelected={(photo) => {
=======
                  uploadedConfirmed={Boolean(selectedPhoto && uploadedPhotoUriRef.current === selectedPhoto.uri)}
                  error={photoError}
                  disabled={submitting}
                  onPhotoSelected={(photo) => {
                    uploadedPhotoUriRef.current = null;
                    uploadIdempotencyKeyRef.current = `upload-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
>>>>>>> 0940e18 (fix: rider submit application error)
                    setSelectedPhoto(photo);
                    setPhotoError(null);
                    setSubmitError(null);
                  }}
                  onPhotoRemoved={() => {
<<<<<<< HEAD
=======
                    uploadedPhotoUriRef.current = null;
                    uploadIdempotencyKeyRef.current = `upload-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
>>>>>>> 0940e18 (fix: rider submit application error)
                    setSelectedPhoto(null);
                    setPhotoError(null);
                  }}
                  onValidationError={setPhotoError}
                />

                {submitError ? (
                  <View style={styles.errorBanner} accessibilityRole="alert">
                    <AlertCircle size={18} color={NITOSI_COLORS.red} style={styles.errorIcon} />
                    <View style={styles.errorCopy}>
                      <Text style={styles.errorText}>{submitError}</Text>
                      {duplicateEmailHit ? (
                        <TouchableOpacity
                          onPress={onBackToLogin}
                          style={styles.inlineSignInBtn}
                          accessibilityRole="button"
                        >
                          <Text style={styles.inlineSignInText}>Go to Sign In</Text>
                        </TouchableOpacity>
                      ) : null}
                    </View>
                  </View>
                ) : null}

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
                  accessibilityLabel="Submit rider application"
                >
                  {submitting ? (
                    <View style={styles.btnContent}>
                      <ActivityIndicator color={NITOSI_COLORS.bone} size="small" />
                      <Text style={styles.primaryBtnText}>
                        {phaseLabel || 'Submitting application...'}
                      </Text>
                    </View>
                  ) : (
                    <Text style={styles.primaryBtnText}>Submit Application</Text>
                  )}
                </TouchableOpacity>

                {!selectedPhoto ? (
                  <Text style={styles.photoRequiredHint}>
                    Select or capture a motorcycle photo above to submit.
                  </Text>
                ) : null}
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
    fontSize: 28,
    lineHeight: 34,
    fontWeight: '800',
    letterSpacing: -0.6,
    color: NITOSI_COLORS.obsidian,
    marginBottom: 8,
  },
  subtitle: {
    fontSize: 15,
    lineHeight: 22,
    color: NITOSI_COLORS.charcoal,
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
    fontSize: 13,
    fontWeight: '700',
    color: NITOSI_COLORS.obsidian,
    marginBottom: 8,
  },
  modeCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    backgroundColor: NITOSI_COLORS.white,
    borderWidth: 1.5,
    borderColor: NITOSI_COLORS.obsidian,
    borderRadius: NITOSI_RADII.md,
    paddingHorizontal: 14,
    paddingVertical: 12,
  },
  modeIconWrap: {
    width: 38,
    height: 38,
    borderRadius: NITOSI_RADII.sm,
    backgroundColor: NITOSI_COLORS.terracottaSoft,
    alignItems: 'center',
    justifyContent: 'center',
  },
  modeCopy: {
    flex: 1,
  },
  modeTitle: {
    fontSize: 14,
    fontWeight: '700',
    color: NITOSI_COLORS.obsidian,
  },
  modeSub: {
    fontSize: 12,
    color: NITOSI_COLORS.muted,
    marginTop: 1,
  },
  infoBanner: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 8,
    backgroundColor: NITOSI_COLORS.sageBg,
    borderWidth: 1,
    borderColor: NITOSI_COLORS.sage,
    borderRadius: NITOSI_RADII.md,
    padding: 12,
    marginBottom: 14,
  },
  infoBannerText: {
    flex: 1,
    fontSize: 13,
    lineHeight: 18,
    fontWeight: '600',
    color: NITOSI_COLORS.sageDark,
  },
  errorBanner: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    backgroundColor: NITOSI_COLORS.redBg,
    borderWidth: 1,
    borderColor: 'rgba(184, 51, 42, 0.35)',
    borderRadius: NITOSI_RADII.md,
    padding: 13,
    marginTop: 14,
  },
  errorIcon: {
    marginTop: 1,
    marginRight: 9,
  },
  errorCopy: {
    flex: 1,
  },
  errorText: {
    fontSize: 13,
    lineHeight: 18,
    fontWeight: '600',
    color: NITOSI_COLORS.red,
  },
  inlineSignInBtn: {
    marginTop: 8,
    alignSelf: 'flex-start',
  },
  inlineSignInText: {
    fontSize: 13,
    fontWeight: '800',
    color: NITOSI_COLORS.obsidian,
    textDecorationLine: 'underline',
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
