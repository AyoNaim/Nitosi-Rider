import React, { useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Image,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import {
  AlertTriangle,
  Camera,
  CheckCircle2,
  Clock,
  HelpCircle,
  LogOut,
  RefreshCw,
  ShieldAlert,
} from 'lucide-react-native';
import { NITOSI_COLORS, NITOSI_RADII } from '../theme/tokens';
import { riderApi } from '../lib/api';
import { BACK_PRIORITY, useHardwareBackHandler } from '../navigation/hardwareBack';
import { useNotify } from '../notifications';
import { NitosiRiderLogo } from '../components/NitosiRiderLogo';
import type { RiderDocument, RiderProfile } from '../types';

interface VerificationStateScreenProps {
  rider: RiderProfile;
  documents: RiderDocument[];
  onRefresh: () => Promise<void>;
  onResubmit: () => void;
  onLogout: () => Promise<void>;
}

export function VerificationStateScreen({
  rider,
  documents,
  onRefresh,
  onResubmit,
  onLogout,
}: VerificationStateScreenProps) {
  const notify = useNotify();
  const [refreshing, setRefreshing] = useState(false);
  const [photoUri, setPhotoUri] = useState<string | null>(null);
  const [loadingPhoto, setLoadingPhoto] = useState(false);
  const [supportOpen, setSupportOpen] = useState(false);

  const isSuspended = rider.verificationStatus === 'SUSPENDED';
  const isRejected = rider.verificationStatus === 'REJECTED';
  const latestDoc = documents[0] || null;

  useEffect(() => {
    let active = true;
    if (!latestDoc?.id) {
      setPhotoUri(null);
      return;
    }
    setLoadingPhoto(true);
    riderApi
      .fetchAuthorizedPhotoDataUri(latestDoc.id)
      .then((uri) => {
        if (active) setPhotoUri(uri);
      })
      .finally(() => {
        if (active) setLoadingPhoto(false);
      });
    return () => {
      active = false;
    };
  }, [latestDoc?.id]);

  useHardwareBackHandler(
    () => {
      if (supportOpen) {
        setSupportOpen(false);
        return true;
      }
      return false;
    },
    { enabled: supportOpen, priority: BACK_PRIORITY.INLINE_PANEL },
  );

  const handleRefresh = async () => {
    if (refreshing) return;
    setRefreshing(true);
    try {
      await notify.promise(
        onRefresh,
        {
          loading: 'Checking verification status…',
          success: () =>
            rider.verificationStatus === 'PENDING_REVIEW'
              ? 'Your application is still under review.'
              : 'Verification status refreshed.',
          error: (err) => ({
            message:
              err instanceof Error ? err.message : 'Unable to check verification status right now.',
            action: {
              label: 'Retry',
              onPress: () => {
                handleRefresh().catch(() => {});
              },
            },
          }),
        },
        {
          dedupeKey: 'verification-refresh-status',
          fallbackErrorMessage: 'Unable to check verification status right now.',
        },
      );
    } catch {
      // Handled visually via notify.promise
    } finally {
      setRefreshing(false);
    }
  };

  return (
    <View style={styles.root}>
      <View style={styles.topBar}>
        <NitosiRiderLogo size="sm" />
        <TouchableOpacity
          onPress={onLogout}
          style={styles.signOutTopBtn}
          hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
          accessibilityRole="button"
        >
          <LogOut size={16} color={NITOSI_COLORS.muted} />
          <Text style={styles.signOutTopText}>Sign Out</Text>
        </TouchableOpacity>
      </View>

      <ScrollView
        contentContainerStyle={styles.scrollContent}
        showsVerticalScrollIndicator={false}
      >
        <View style={styles.inner}>
          {/* Status Hero */}
          <View style={styles.heroCard}>
            <View style={styles.emblemInline}>
              {isSuspended ? (
                <ShieldAlert size={24} color={NITOSI_COLORS.red} strokeWidth={1.9} />
              ) : isRejected ? (
                <AlertTriangle size={24} color={NITOSI_COLORS.red} strokeWidth={1.9} />
              ) : (
                <Clock size={24} color={NITOSI_COLORS.terracottaDark} strokeWidth={1.9} />
              )}
            </View>

            <Text style={styles.statusEyebrow}>
              {isSuspended
                ? 'ACCOUNT SUSPENDED'
                : isRejected
                  ? 'ACTION REQUIRED'
                  : 'VERIFICATION PENDING'}
            </Text>

            <Text style={styles.title}>
              {isSuspended
                ? 'Rider account suspended'
                : isRejected
                  ? 'Vehicle photo needs updating'
                  : 'Application submitted'}
            </Text>

            <Text style={styles.body}>
              {isSuspended
                ? rider.suspensionReason ||
                  'Your courier dispatch access has been paused by Nítòsí operations. You cannot go online or accept deliveries.'
                : isRejected
                  ? rider.rejectionReason ||
                    'Our team could not confirm your delivery motorcycle from the submitted photo. Please upload a clearer picture.'
                  : "Your rider application is being reviewed. We'll notify you once our team has completed verification."}
            </Text>
          </View>

          {/* Submitted Vehicle Photograph Card */}
          {latestDoc ? (
            <View style={styles.photoCard}>
              <Text style={styles.sectionHeader}>Submitted vehicle photograph</Text>
              {photoUri ? (
                <Image
                  source={{ uri: photoUri }}
                  style={styles.vehiclePhoto}
                  resizeMode="cover"
                  accessibilityLabel="Your submitted motorcycle photograph"
                />
              ) : (
                <View style={styles.photoFallback}>
                  {loadingPhoto ? (
                    <ActivityIndicator color={NITOSI_COLORS.terracotta} />
                  ) : (
                    <>
                      <Camera size={22} color={NITOSI_COLORS.muted} />
                      <Text style={styles.photoFallbackText}>
                        {latestDoc.originalFilename}
                      </Text>
                    </>
                  )}
                </View>
              )}
              <View style={styles.photoMetaRow}>
                <Text style={styles.photoMetaText} numberOfLines={1}>
                  {rider.fullName} · {rider.phone}
                </Text>
                <Text style={styles.photoSizeText}>
                  {Math.max(1, Math.round(latestDoc.sizeBytes / 1024))} KB
                </Text>
              </View>
            </View>
          ) : null}

          {/* Clear Verification Checklist for Pending Applications */}
          {!isSuspended && !isRejected ? (
            <View style={styles.stepsCard}>
              <Text style={styles.sectionHeader}>What happens next</Text>
              <View style={styles.stepRow}>
                <CheckCircle2 size={18} color={NITOSI_COLORS.sageDark} />
                <Text style={styles.stepTextDone}>Rider account created ({rider.email})</Text>
              </View>
              <View style={styles.stepRow}>
                <CheckCircle2 size={18} color={NITOSI_COLORS.sageDark} />
                <Text style={styles.stepTextDone}>Motorcycle photograph uploaded securely</Text>
              </View>
              <View style={styles.stepRow}>
                <Clock size={18} color={NITOSI_COLORS.terracottaDark} />
                <Text style={styles.stepTextActive}>
                  Osogbo dispatch admin reviews and approves your account
                </Text>
              </View>
            </View>
          ) : null}

          {/* Primary CTA */}
          {isRejected ? (
            <TouchableOpacity
              style={styles.primaryBtn}
              onPress={onResubmit}
              activeOpacity={0.86}
              accessibilityRole="button"
            >
              <Camera size={18} color={NITOSI_COLORS.bone} />
              <Text style={styles.primaryBtnText}>Upload New Vehicle Photo</Text>
            </TouchableOpacity>
          ) : (
            <TouchableOpacity
              style={styles.primaryBtn}
              onPress={handleRefresh}
              disabled={refreshing}
              activeOpacity={0.86}
              accessibilityRole="button"
            >
              {refreshing ? (
                <ActivityIndicator color={NITOSI_COLORS.bone} size="small" />
              ) : (
                <>
                  <RefreshCw size={17} color={NITOSI_COLORS.bone} />
                  <Text style={styles.primaryBtnText}>Check Verification Status</Text>
                </>
              )}
            </TouchableOpacity>
          )}

          {/* Support & Sign Out */}
          <TouchableOpacity
            style={styles.supportToggle}
            onPress={() => setSupportOpen((prev) => !prev)}
            accessibilityRole="button"
          >
            <HelpCircle size={16} color={NITOSI_COLORS.charcoal} />
            <Text style={styles.supportToggleText}>Need help with verification?</Text>
          </TouchableOpacity>

          {supportOpen ? (
            <View style={styles.supportBox}>
              <Text style={styles.supportBoxTitle}>Nítòsí Osogbo Operations</Text>
              <Text style={styles.supportBoxBody}>
                Verification reviews ensure safe, reliable local deliveries. Once an administrator approves your vehicle photograph, tap "Check Verification Status" above to go online immediately.
              </Text>
            </View>
          ) : null}

          <TouchableOpacity
            style={styles.secondaryBtn}
            onPress={onLogout}
            accessibilityRole="button"
          >
            <Text style={styles.secondaryBtnText}>Sign Out</Text>
          </TouchableOpacity>
        </View>
      </ScrollView>
    </View>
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
    paddingTop: 14,
    paddingBottom: 12,
    borderBottomWidth: 1,
    borderBottomColor: NITOSI_COLORS.boneBorder,
  },
  signOutTopBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    minHeight: 38,
  },
  signOutTopText: {
    fontSize: 13,
    fontWeight: '600',
    color: NITOSI_COLORS.muted,
  },
  scrollContent: {
    flexGrow: 1,
    paddingHorizontal: 22,
    paddingTop: 22,
    paddingBottom: 34,
  },
  inner: {
    maxWidth: 460,
    width: '100%',
    alignSelf: 'center',
  },
  heroCard: {
    backgroundColor: NITOSI_COLORS.boneElevated,
    borderWidth: 1,
    borderColor: NITOSI_COLORS.boneBorder,
    borderRadius: NITOSI_RADII.lg,
    padding: 20,
    marginBottom: 16,
  },
  emblemInline: {
    alignSelf: 'flex-start',
    marginBottom: 10,
  },
  statusEyebrow: {
    fontSize: 11,
    fontWeight: '800',
    letterSpacing: 1.4,
    color: NITOSI_COLORS.terracottaDark,
    marginBottom: 6,
  },
  title: {
    fontSize: 25,
    lineHeight: 31,
    fontWeight: '800',
    letterSpacing: -0.5,
    color: NITOSI_COLORS.obsidian,
    marginBottom: 8,
  },
  body: {
    fontSize: 14.5,
    lineHeight: 21,
    color: NITOSI_COLORS.charcoal,
  },
  photoCard: {
    backgroundColor: NITOSI_COLORS.white,
    borderWidth: 1,
    borderColor: NITOSI_COLORS.boneBorder,
    borderRadius: NITOSI_RADII.lg,
    padding: 14,
    marginBottom: 16,
  },
  sectionHeader: {
    fontSize: 13,
    fontWeight: '700',
    color: NITOSI_COLORS.obsidian,
    marginBottom: 10,
  },
  vehiclePhoto: {
    width: '100%',
    height: 185,
    borderRadius: NITOSI_RADII.md,
    backgroundColor: NITOSI_COLORS.bone,
  },
  photoFallback: {
    height: 120,
    borderRadius: NITOSI_RADII.md,
    backgroundColor: NITOSI_COLORS.boneElevated,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
  },
  photoFallbackText: {
    fontSize: 12.5,
    color: NITOSI_COLORS.muted,
  },
  photoMetaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginTop: 10,
  },
  photoMetaText: {
    flex: 1,
    fontSize: 13,
    fontWeight: '600',
    color: NITOSI_COLORS.charcoal,
    marginRight: 8,
  },
  photoSizeText: {
    fontSize: 12,
    fontWeight: '600',
    color: NITOSI_COLORS.muted,
  },
  stepsCard: {
    backgroundColor: NITOSI_COLORS.boneElevated,
    borderWidth: 1,
    borderColor: NITOSI_COLORS.boneBorder,
    borderRadius: NITOSI_RADII.lg,
    padding: 16,
    marginBottom: 20,
    gap: 12,
  },
  stepRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 10,
  },
  stepTextDone: {
    flex: 1,
    fontSize: 13.5,
    lineHeight: 19,
    color: NITOSI_COLORS.charcoal,
  },
  stepTextActive: {
    flex: 1,
    fontSize: 13.5,
    lineHeight: 19,
    fontWeight: '700',
    color: NITOSI_COLORS.obsidian,
  },
  primaryBtn: {
    minHeight: 54,
    flexDirection: 'row',
    gap: 8,
    backgroundColor: NITOSI_COLORS.obsidian,
    borderRadius: NITOSI_RADII.md,
    justifyContent: 'center',
    alignItems: 'center',
    paddingHorizontal: 18,
  },
  primaryBtnText: {
    fontSize: 15,
    fontWeight: '700',
    color: NITOSI_COLORS.bone,
  },
  supportToggle: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    marginTop: 18,
    minHeight: 38,
  },
  supportToggleText: {
    fontSize: 13.5,
    fontWeight: '600',
    color: NITOSI_COLORS.charcoal,
  },
  supportBox: {
    marginTop: 8,
    backgroundColor: NITOSI_COLORS.white,
    borderWidth: 1,
    borderColor: NITOSI_COLORS.boneBorder,
    borderRadius: NITOSI_RADII.md,
    padding: 14,
  },
  supportBoxTitle: {
    fontSize: 13,
    fontWeight: '700',
    color: NITOSI_COLORS.obsidian,
    marginBottom: 4,
  },
  supportBoxBody: {
    fontSize: 12.5,
    lineHeight: 18,
    color: NITOSI_COLORS.charcoal,
  },
  secondaryBtn: {
    marginTop: 14,
    minHeight: 48,
    borderWidth: 1.5,
    borderColor: NITOSI_COLORS.boneBorder,
    borderRadius: NITOSI_RADII.md,
    justifyContent: 'center',
    alignItems: 'center',
  },
  secondaryBtnText: {
    fontSize: 14,
    fontWeight: '700',
    color: NITOSI_COLORS.charcoal,
  },
});
