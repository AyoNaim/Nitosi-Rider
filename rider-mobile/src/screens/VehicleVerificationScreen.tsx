import React, { useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { AlertTriangle, ArrowLeft, LogOut, ShieldCheck } from 'lucide-react-native';
import { NITOSI_COLORS, NITOSI_RADII } from '../theme/tokens';
import { riderApi } from '../lib/api';
import { BACK_PRIORITY, useHardwareBackHandler } from '../navigation/hardwareBack';
import { useNotify } from '../notifications';
import { NitosiRiderLogo } from '../components/NitosiRiderLogo';
import { VehiclePhotoUploader, type SelectedVehiclePhoto } from '../components/VehiclePhotoUploader';
import type { RiderDocument, RiderProfile } from '../types';

interface VehicleVerificationScreenProps {
  rider: RiderProfile;
  documents: RiderDocument[];
  onRefresh: () => Promise<void>;
  onBack?: () => void;
  onLogout: () => Promise<void>;
}

export function VehicleVerificationScreen({
  rider,
  documents,
  onRefresh,
  onBack,
  onLogout,
}: VehicleVerificationScreenProps) {
  const notify = useNotify();
  const [selectedPhoto, setSelectedPhoto] = useState<SelectedVehiclePhoto | null>(null);
  const [existingPreviewUri, setExistingPreviewUri] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [uploadProgress, setUploadProgress] = useState(0);
  const [uploadedConfirmed, setUploadedConfirmed] = useState(false);
  const [uploadFailed, setUploadFailed] = useState(false);
  const uploadedPhotoUriRef = useRef<string | null>(null);
  const uploadIdempotencyKeyRef = useRef<string>(`upload-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`);

  const latestDoc = documents[0] || null;

  useEffect(() => {
    let active = true;
    if (!latestDoc?.id) {
      setExistingPreviewUri(null);
      return;
    }
    riderApi.fetchAuthorizedPhotoDataUri(latestDoc.id).then((uri) => {
      if (active && uri) setExistingPreviewUri(uri);
    });
    return () => {
      active = false;
    };
  }, [latestDoc?.id]);

  useHardwareBackHandler(
    () => {
      if (uploading) return true;
      if (onBack) {
        onBack();
        return true;
      }
      return false;
    },
    { enabled: uploading || Boolean(onBack), priority: BACK_PRIORITY.SCREEN },
  );

  const needsVerificationSubmit =
    rider.verificationStatus === 'NOT_SUBMITTED' || rider.verificationStatus === 'REJECTED';

  const canSubmit = Boolean(selectedPhoto) || (needsVerificationSubmit && Boolean(latestDoc));

  const handleSubmit = async () => {
    if (uploading) return;
    notify.dismissByKey('vehicle-upload-error');

    if (!selectedPhoto && !latestDoc) {
      notify.warning('Select or take a photograph of your delivery motorcycle first.', {
        dedupeKey: 'vehicle-upload-error',
      });
      return;
    }

    setUploadFailed(false);
    setUploading(true);
    setUploadProgress(0.12);
    try {
      await notify.promise(
        async () => {
          if (selectedPhoto && uploadedPhotoUriRef.current !== selectedPhoto.uri) {
            await riderApi.uploadVehiclePhotoFromUri(
              selectedPhoto.uri,
              selectedPhoto.mimeType,
              selectedPhoto.filename,
              (fraction) => setUploadProgress(Math.max(0.18, Math.min(0.92, fraction))),
              uploadIdempotencyKeyRef.current,
            );
            uploadedPhotoUriRef.current = selectedPhoto.uri;
            setUploadedConfirmed(true);
          }

          if (needsVerificationSubmit || selectedPhoto) {
            if (rider.verificationStatus !== 'APPROVED') {
              await riderApi.submitVerification();
            }
          }

          setUploadProgress(1);
          await onRefresh();
        },
        {
          loading: 'Uploading vehicle photograph…',
          success: 'Vehicle photograph submitted for review.',
          error: (err) => ({
            message:
              err instanceof Error
                ? err.message
                : 'Could not upload motorcycle photograph. Please try again.',
            action: {
              label: 'Retry',
              onPress: () => {
                handleSubmit().catch(() => {});
              },
            },
          }),
        },
        {
          dedupeKey: 'vehicle-submit',
          fallbackErrorMessage: 'Could not upload motorcycle photograph. Please try again.',
        },
      );
    } catch {
      setUploadFailed(true);
    } finally {
      setUploading(false);
    }
  };

  return (
    <View style={styles.root}>
      <View style={styles.topBar}>
        {onBack ? (
          <TouchableOpacity
            onPress={onBack}
            disabled={uploading}
            style={styles.backBtn}
            hitSlop={{ top: 10, bottom: 10, left: 10, right: 12 }}
            accessibilityRole="button"
          >
            <ArrowLeft size={20} color={NITOSI_COLORS.obsidian} />
            <Text style={styles.backLabel}>Back</Text>
          </TouchableOpacity>
        ) : (
          <NitosiRiderLogo size="sm" />
        )}

        <TouchableOpacity
          onPress={onLogout}
          disabled={uploading}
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
          <Text style={styles.eyebrow}>VEHICLE VERIFICATION</Text>
          <Text style={styles.heading}>
            {rider.verificationStatus === 'REJECTED'
              ? 'Upload a clearer vehicle photo'
              : 'Add your motorcycle photo'}
          </Text>
          <Text style={styles.subtitle}>
            Take or choose a clear photo of the delivery motorcycle you'll ride in Osogbo. Our operations team reviews it before activating dispatch.
          </Text>

          {rider.verificationStatus === 'REJECTED' && rider.rejectionReason ? (
            <View style={styles.rejectBanner}>
              <AlertTriangle size={18} color={NITOSI_COLORS.red} style={styles.rejectIcon} />
              <View style={styles.rejectCopy}>
                <Text style={styles.rejectTitle}>Previous review feedback</Text>
                <Text style={styles.rejectBody}>{rider.rejectionReason}</Text>
              </View>
            </View>
          ) : null}

          <VehiclePhotoUploader
            selectedPhoto={selectedPhoto}
            existingPreviewUri={existingPreviewUri}
            existingUploadedLabel={
              latestDoc
                ? `${latestDoc.originalFilename} (${Math.max(1, Math.round(latestDoc.sizeBytes / 1024))} KB)`
                : null
            }
            uploading={uploading}
            uploadProgress={uploadProgress}
            uploadedConfirmed={uploadedConfirmed}
            uploadFailed={uploadFailed}
            disabled={uploading}
            onPhotoSelected={(photo) => {
              uploadedPhotoUriRef.current = null;
              uploadIdempotencyKeyRef.current = `upload-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
              setSelectedPhoto(photo);
              setUploadedConfirmed(false);
              setUploadFailed(false);
              notify.dismissByKey('vehicle-upload-error');
            }}
            onPhotoRemoved={() => {
              uploadedPhotoUriRef.current = null;
              uploadIdempotencyKeyRef.current = `upload-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
              setSelectedPhoto(null);
              setUploadedConfirmed(false);
              setUploadFailed(false);
              notify.dismissByKey('vehicle-upload-error');
            }}
            onValidationError={(msg) => {
              if (msg) {
                notify.warning(msg, { dedupeKey: 'vehicle-upload-error' });
              } else {
                notify.dismissByKey('vehicle-upload-error');
              }
            }}
          />

          <View style={styles.trustNote}>
            <ShieldCheck size={16} color={NITOSI_COLORS.sageDark} />
            <Text style={styles.trustText}>
              Photos stay private to authorized Nítòsí verification administrators.
            </Text>
          </View>

          <TouchableOpacity
            style={[styles.primaryBtn, (!canSubmit || uploading) && styles.btnDisabled]}
            onPress={handleSubmit}
            disabled={!canSubmit || uploading}
            activeOpacity={0.86}
            accessibilityRole="button"
            accessibilityLabel="Submit vehicle photograph for verification"
          >
            {uploading ? (
              <View style={styles.btnContent}>
                <ActivityIndicator color={NITOSI_COLORS.bone} size="small" />
                <Text style={styles.primaryBtnText}>Submitting photo...</Text>
              </View>
            ) : (
              <Text style={styles.primaryBtnText}>
                {selectedPhoto ? 'Upload & Submit for Review' : 'Submit Existing Photo for Review'}
              </Text>
            )}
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
  signOutTopBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    minHeight: 38,
    paddingHorizontal: 4,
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
  eyebrow: {
    fontSize: 11,
    fontWeight: '800',
    letterSpacing: 1.5,
    color: NITOSI_COLORS.terracottaDark,
    marginBottom: 8,
  },
  heading: {
    fontSize: 27,
    lineHeight: 33,
    fontWeight: '800',
    letterSpacing: -0.6,
    color: NITOSI_COLORS.obsidian,
    marginBottom: 8,
  },
  subtitle: {
    fontSize: 15,
    lineHeight: 22,
    color: NITOSI_COLORS.charcoal,
    marginBottom: 18,
  },
  rejectBanner: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    backgroundColor: NITOSI_COLORS.redBg,
    borderWidth: 1,
    borderColor: 'rgba(184, 51, 42, 0.35)',
    borderRadius: NITOSI_RADII.md,
    padding: 13,
    marginBottom: 16,
  },
  rejectIcon: {
    marginTop: 2,
    marginRight: 10,
  },
  rejectCopy: {
    flex: 1,
  },
  rejectTitle: {
    fontSize: 13,
    fontWeight: '700',
    color: NITOSI_COLORS.red,
    marginBottom: 3,
  },
  rejectBody: {
    fontSize: 13,
    lineHeight: 18,
    color: NITOSI_COLORS.obsidian,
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
});
