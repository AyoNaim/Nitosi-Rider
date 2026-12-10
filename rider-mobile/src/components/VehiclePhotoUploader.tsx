import React, { useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Image,
  Platform,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
<<<<<<< HEAD
import * as ImagePicker from 'expo-image-picker';
import { Camera, CheckCircle2, Image as ImageIcon, RefreshCw, Trash2 } from 'lucide-react-native';
import Svg, { Circle, Path, Rect } from 'react-native-svg';
=======
import * as FileSystem from 'expo-file-system';
import * as ImagePicker from 'expo-image-picker';
import { Camera, CheckCircle2, Image as ImageIcon, RefreshCw, Trash2 } from 'lucide-react-native';
import Svg, { Circle, Path, Rect } from 'react-native-svg';
import { VERCEL_SAFE_UPLOAD_BYTES, type UploadImageMimeType } from '../lib/api';
>>>>>>> 0940e18 (fix: rider submit application error)
import { NITOSI_COLORS, NITOSI_RADII } from '../theme/tokens';

export interface SelectedVehiclePhoto {
  uri: string;
<<<<<<< HEAD
  mimeType: 'image/jpeg' | 'image/png' | 'image/webp';
=======
  mimeType: UploadImageMimeType;
>>>>>>> 0940e18 (fix: rider submit application error)
  filename: string;
  sizeBytes?: number;
}

interface VehiclePhotoUploaderProps {
  selectedPhoto: SelectedVehiclePhoto | null;
  existingUploadedLabel?: string | null;
  existingPreviewUri?: string | null;
  uploading: boolean;
  uploadProgress: number; // 0..1
  uploadedConfirmed?: boolean;
  error?: string | null;
  disabled?: boolean;
  onPhotoSelected: (photo: SelectedVehiclePhoto) => void;
  onPhotoRemoved: () => void;
  onValidationError: (message: string | null) => void;
}

<<<<<<< HEAD
const MAX_FILE_BYTES = 5 * 1024 * 1024;

function normalizeMime(rawMime?: string | null, uri?: string): 'image/jpeg' | 'image/png' | 'image/webp' | null {
=======
const MAX_FILE_BYTES = VERCEL_SAFE_UPLOAD_BYTES;

function normalizeMime(rawMime?: string | null, uri?: string, fileName?: string | null): UploadImageMimeType | null {
>>>>>>> 0940e18 (fix: rider submit application error)
  const normalized = rawMime?.toLowerCase().trim();
  if (normalized === 'image/jpeg' || normalized === 'image/jpg') return 'image/jpeg';
  if (normalized === 'image/png') return 'image/png';
  if (normalized === 'image/webp') return 'image/webp';
<<<<<<< HEAD
  if (!normalized && uri) {
    const clean = uri.split('?')[0]?.toLowerCase() || '';
    if (clean.endsWith('.png')) return 'image/png';
    if (clean.endsWith('.webp')) return 'image/webp';
    if (clean.endsWith('.jpg') || clean.endsWith('.jpeg')) return 'image/jpeg';
  }
  if (normalized?.startsWith('image/')) {
    return null;
  }
  return 'image/jpeg';
}

function toSelectedPhoto(asset: ImagePicker.ImagePickerAsset): {
  photo?: SelectedVehiclePhoto;
  validationError?: string;
} {
  const mimeType = normalizeMime(asset.mimeType, asset.uri);
=======
  if (normalized?.startsWith('image/')) {
    return null;
  }

  const candidate = (fileName || uri || '').split('?')[0]?.toLowerCase() || '';
  if (candidate.endsWith('.png')) return 'image/png';
  if (candidate.endsWith('.webp')) return 'image/webp';
  if (candidate.endsWith('.jpg') || candidate.endsWith('.jpeg')) return 'image/jpeg';

  // Let server magic-byte detection validate unknown/extensionless Android content:// gallery URIs
  return 'application/octet-stream';
}

async function toSelectedPhoto(asset: ImagePicker.ImagePickerAsset): Promise<{
  photo?: SelectedVehiclePhoto;
  validationError?: string;
}> {
  const mimeType = normalizeMime(asset.mimeType, asset.uri, asset.fileName);
>>>>>>> 0940e18 (fix: rider submit application error)
  if (!mimeType) {
    return {
      validationError:
        'Unsupported image format. Please capture or choose a JPEG, PNG, or WebP photograph.',
    };
  }

<<<<<<< HEAD
  if (typeof asset.fileSize === 'number' && asset.fileSize > MAX_FILE_BYTES) {
    return {
      validationError:
        'This image exceeds 5 MB. Please choose a smaller photograph or retake using the camera.',
=======
  let sizeBytes = typeof asset.fileSize === 'number' ? asset.fileSize : undefined;
  if (Platform.OS !== 'web' && sizeBytes === undefined) {
    const info = await FileSystem.getInfoAsync(asset.uri).catch(() => null);
    if (info && info.exists && 'size' in info && typeof info.size === 'number') {
      sizeBytes = info.size;
    }
  }

  if (sizeBytes === 0) {
    return {
      validationError: 'The selected image file appears empty. Please capture or choose another photograph.',
    };
  }
  if (typeof sizeBytes === 'number' && sizeBytes > MAX_FILE_BYTES) {
    return {
      validationError:
        'This image exceeds the 4 MB upload limit. Please choose a smaller photograph or retake using the camera.',
>>>>>>> 0940e18 (fix: rider submit application error)
    };
  }

  const ext = mimeType === 'image/png' ? 'png' : mimeType === 'image/webp' ? 'webp' : 'jpg';
  return {
    photo: {
      uri: asset.uri,
      mimeType,
      filename: asset.fileName || `motorcycle-verification.${ext}`,
<<<<<<< HEAD
      sizeBytes: asset.fileSize ?? undefined,
=======
      sizeBytes,
>>>>>>> 0940e18 (fix: rider submit application error)
    },
  };
}

function MotorcycleFrameIllustration() {
  return (
    <Svg width={96} height={64} viewBox="0 0 96 64" fill="none">
      {/* Subtle geometric viewfinder frame */}
      <Path d="M8 18V10H18" stroke={NITOSI_COLORS.terracotta} strokeWidth={2.5} strokeLinecap="round" strokeLinejoin="round" />
      <Path d="M78 10H88V18" stroke={NITOSI_COLORS.terracotta} strokeWidth={2.5} strokeLinecap="round" strokeLinejoin="round" />
      <Path d="M8 46V54H18" stroke={NITOSI_COLORS.terracotta} strokeWidth={2.5} strokeLinecap="round" strokeLinejoin="round" />
      <Path d="M78 54H88V46" stroke={NITOSI_COLORS.terracotta} strokeWidth={2.5} strokeLinecap="round" strokeLinejoin="round" />
      {/* Ground line */}
      <Path d="M18 48H78" stroke={NITOSI_COLORS.boneBorder} strokeWidth={2} strokeLinecap="round" />
      {/* Wheels */}
      <Circle cx={28} cy={40} r={9} stroke={NITOSI_COLORS.obsidian} strokeWidth={2.8} fill={NITOSI_COLORS.boneElevated} />
      <Circle cx={28} cy={40} r={2.5} fill={NITOSI_COLORS.terracotta} />
      <Circle cx={68} cy={40} r={9} stroke={NITOSI_COLORS.obsidian} strokeWidth={2.8} fill={NITOSI_COLORS.boneElevated} />
      <Circle cx={68} cy={40} r={2.5} fill={NITOSI_COLORS.sageDark} />
      {/* Clean geometric motorcycle frame & courier box */}
      <Path
        d="M28 40L39 27H54L68 40M39 27L35 20H29M54 27L60 19H66"
        stroke={NITOSI_COLORS.obsidian}
        strokeWidth={2.8}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <Rect x={22} y={17} width={11} height={8} rx={2} fill={NITOSI_COLORS.terracotta} />
    </Svg>
  );
}

async function launchCameraWithFallback(): Promise<ImagePicker.ImagePickerResult> {
  try {
    return await ImagePicker.launchCameraAsync({
      mediaTypes: ['images'],
      quality: 0.72,
      exif: false,
    });
  } catch {
    // Retry without bitmap recompression (RawImageExporter) in case ImageLoader/Glide fails on a device ROM
    return await ImagePicker.launchCameraAsync({
      mediaTypes: ['images'],
      quality: 1,
      exif: false,
    });
  }
}

async function launchGalleryWithFallback(): Promise<ImagePicker.ImagePickerResult> {
  try {
    return await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ['images'],
      quality: 0.72,
      exif: false,
    });
  } catch {
    // Fallback 1: classic ACTION_GET_CONTENT chooser on OEM ROMs where Android Photo Picker fails
    try {
      return await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ['images'],
<<<<<<< HEAD
        quality: 0.72,
=======
        quality: 0.65,
>>>>>>> 0940e18 (fix: rider submit application error)
        exif: false,
        legacy: true,
      });
    } catch {
      // Fallback 2: raw copy without Glide bitmap recompression
      return await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ['images'],
        quality: 1,
        exif: false,
        legacy: true,
      });
    }
  }
}

export function VehiclePhotoUploader({
  selectedPhoto,
  existingUploadedLabel,
  existingPreviewUri,
  uploading,
  uploadProgress,
  uploadedConfirmed = false,
  error,
  disabled = false,
  onPhotoSelected,
  onPhotoRemoved,
  onValidationError,
}: VehiclePhotoUploaderProps) {
  const [picking, setPicking] = useState(false);

  // Recover any photo captured if Android temporarily destroyed MainActivity while camera was open
  useEffect(() => {
    if (Platform.OS !== 'android') return;
    let active = true;
    ImagePicker.getPendingResultAsync()
<<<<<<< HEAD
      .then((pending) => {
        if (!active || !pending) return;
        if ('assets' in pending && !pending.canceled && pending.assets?.[0]) {
          const parsed = toSelectedPhoto(pending.assets[0]);
=======
      .then(async (pending) => {
        if (!active || !pending) return;
        if ('assets' in pending && !pending.canceled && pending.assets?.[0]) {
          const parsed = await toSelectedPhoto(pending.assets[0]);
          if (!active) return;
>>>>>>> 0940e18 (fix: rider submit application error)
          if (parsed.validationError) {
            onValidationError(parsed.validationError);
          } else if (parsed.photo) {
            onPhotoSelected(parsed.photo);
          }
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [onPhotoSelected, onValidationError]);

  const handlePick = async (fromCamera: boolean) => {
    if (picking || uploading || disabled) return;
    onValidationError(null);
    setPicking(true);

    try {
      if (fromCamera) {
        const perm = await ImagePicker.requestCameraPermissionsAsync();
        if (perm.status !== 'granted') {
          onValidationError(
            perm.canAskAgain === false
              ? 'Camera access is turned off in Android Settings. Enable Camera permission or choose a photo from Gallery.'
              : 'Camera permission is needed to photograph your motorcycle.',
          );
          return;
        }
      } else {
        // Android 13+ Photo Picker doesn't strictly require media permission, but requesting handles legacy Android < 13 cleanly
        const perm = await ImagePicker.requestMediaLibraryPermissionsAsync().catch(() => ({
          status: 'granted',
          canAskAgain: true,
        }));
        if (perm.status !== 'granted' && Number(Platform.Version) < 33) {
          onValidationError(
            perm.canAskAgain === false
              ? 'Photos permission is turned off in Android Settings. Enable storage access or take a new photo with the camera.'
              : 'Gallery permission is needed to choose a photo of your motorcycle.',
          );
          return;
        }
      }

      const result = fromCamera
        ? await launchCameraWithFallback()
        : await launchGalleryWithFallback();

      if (result.canceled || !result.assets?.[0]) {
        return;
      }

<<<<<<< HEAD
      const parsed = toSelectedPhoto(result.assets[0]);
=======
      const parsed = await toSelectedPhoto(result.assets[0]);
>>>>>>> 0940e18 (fix: rider submit application error)
      if (parsed.validationError) {
        onValidationError(parsed.validationError);
        return;
      }
      if (parsed.photo) {
        onPhotoSelected(parsed.photo);
      }
    } catch (err) {
      const detail = err instanceof Error && err.message ? ` (${err.message})` : '';
      onValidationError(
        fromCamera
          ? `Could not open device camera${detail}. Try choosing a photo from your gallery instead.`
          : `Could not read the selected image from your gallery${detail}. Please try another photo.`,
      );
    } finally {
      setPicking(false);
    }
  };

  const activePreviewUri = selectedPhoto?.uri || existingPreviewUri || null;
  const pct = Math.max(8, Math.min(100, Math.round(uploadProgress * 100)));

  return (
    <View style={styles.container}>
      {activePreviewUri ? (
        <View style={styles.previewCard}>
          <Image
            source={{ uri: activePreviewUri }}
            style={styles.previewImage}
            resizeMode="cover"
            accessibilityLabel="Selected motorcycle photograph preview"
          />

          <View style={styles.previewMetaRow}>
            <View style={styles.statusRow}>
              <CheckCircle2
                size={17}
                color={uploadedConfirmed ? NITOSI_COLORS.sageDark : NITOSI_COLORS.terracottaDark}
              />
              <Text style={styles.statusLabel} numberOfLines={1}>
                {uploading
                  ? `Uploading photo (${pct}%)...`
                  : uploadedConfirmed
                    ? 'Uploaded for review'
                    : selectedPhoto
                      ? `Ready to submit${selectedPhoto.sizeBytes ? ` · ${Math.max(1, Math.round(selectedPhoto.sizeBytes / 1024))} KB` : ''}`
                      : existingUploadedLabel || 'Submitted vehicle photo'}
              </Text>
            </View>
          </View>

          {uploading ? (
            <View style={styles.progressTrack}>
              <View style={[styles.progressFill, { width: `${pct}%` }]} />
            </View>
          ) : null}

          <View style={styles.previewActions}>
            <TouchableOpacity
              style={styles.actionSecondary}
              onPress={() => handlePick(true)}
              disabled={uploading || picking || disabled}
              accessibilityRole="button"
              accessibilityLabel="Retake motorcycle photo with camera"
            >
              <RefreshCw size={15} color={NITOSI_COLORS.obsidian} />
              <Text style={styles.actionSecondaryText}>Retake</Text>
            </TouchableOpacity>

            <TouchableOpacity
              style={styles.actionSecondary}
              onPress={() => handlePick(false)}
              disabled={uploading || picking || disabled}
              accessibilityRole="button"
              accessibilityLabel="Choose a different motorcycle photo from gallery"
            >
              <ImageIcon size={15} color={NITOSI_COLORS.obsidian} />
              <Text style={styles.actionSecondaryText}>Replace</Text>
            </TouchableOpacity>

            {selectedPhoto ? (
              <TouchableOpacity
                style={styles.actionRemove}
                onPress={onPhotoRemoved}
                disabled={uploading || picking || disabled}
                accessibilityRole="button"
                accessibilityLabel="Remove selected motorcycle photo"
              >
                <Trash2 size={15} color={NITOSI_COLORS.red} />
                <Text style={styles.actionRemoveText}>Remove</Text>
              </TouchableOpacity>
            ) : null}
          </View>
        </View>
      ) : (
        <View style={styles.dropzone}>
          <View style={styles.illustrationWrap}>
            <MotorcycleFrameIllustration />
          </View>

          <Text style={styles.dropTitle}>Photograph your delivery motorcycle</Text>
          <Text style={styles.dropInstruction}>
            Take a clear photo of the motorcycle you'll use for deliveries. Our team will review it before activating your rider account.
          </Text>

          {existingUploadedLabel ? (
            <View style={styles.existingBanner}>
              <CheckCircle2 size={15} color={NITOSI_COLORS.sageDark} />
              <Text style={styles.existingBannerText}>{existingUploadedLabel}</Text>
            </View>
          ) : null}

          <View style={styles.triggerColumn}>
            <TouchableOpacity
              style={styles.cameraButton}
              onPress={() => handlePick(true)}
              disabled={picking || uploading || disabled}
              accessibilityRole="button"
              accessibilityLabel="Take motorcycle photo with camera"
            >
              {picking ? (
                <ActivityIndicator color={NITOSI_COLORS.bone} size="small" />
              ) : (
                <>
                  <Camera size={18} color={NITOSI_COLORS.bone} />
                  <Text style={styles.cameraButtonText}>Take Photo with Camera</Text>
                </>
              )}
            </TouchableOpacity>

            <TouchableOpacity
              style={styles.galleryButton}
              onPress={() => handlePick(false)}
              disabled={picking || uploading || disabled}
              accessibilityRole="button"
              accessibilityLabel="Choose motorcycle photo from device gallery"
            >
              <ImageIcon size={17} color={NITOSI_COLORS.obsidian} />
              <Text style={styles.galleryButtonText}>Choose from Gallery</Text>
            </TouchableOpacity>
          </View>

<<<<<<< HEAD
          <Text style={styles.specNote}>JPEG, PNG or WebP · Max 5 MB · Private to Nítòsí Ops</Text>
=======
          <Text style={styles.specNote}>JPEG, PNG or WebP · Max 4 MB · Private to Nítòsí Ops</Text>
>>>>>>> 0940e18 (fix: rider submit application error)
        </View>
      )}

      {error ? (
        <View style={styles.errorBox}>
          <Text style={styles.errorText}>{error}</Text>
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    width: '100%',
  },
  dropzone: {
    backgroundColor: NITOSI_COLORS.boneElevated,
    borderWidth: 1.5,
    borderStyle: 'dashed',
    borderColor: NITOSI_COLORS.borderStrong,
    borderRadius: NITOSI_RADII.lg,
    padding: 20,
    alignItems: 'center',
  },
  illustrationWrap: {
    width: 112,
    height: 76,
    borderRadius: NITOSI_RADII.md,
    backgroundColor: NITOSI_COLORS.white,
    borderWidth: 1,
    borderColor: NITOSI_COLORS.boneBorder,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 14,
  },
  dropTitle: {
    fontSize: 16,
    fontWeight: '700',
    color: NITOSI_COLORS.obsidian,
    textAlign: 'center',
    marginBottom: 6,
  },
  dropInstruction: {
    fontSize: 13,
    lineHeight: 19,
    color: NITOSI_COLORS.charcoal,
    textAlign: 'center',
    marginBottom: 16,
  },
  existingBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    backgroundColor: NITOSI_COLORS.sageBg,
    borderRadius: NITOSI_RADII.sm,
    paddingHorizontal: 12,
    paddingVertical: 8,
    marginBottom: 14,
  },
  existingBannerText: {
    fontSize: 12,
    fontWeight: '600',
    color: NITOSI_COLORS.sageDark,
  },
  triggerColumn: {
    width: '100%',
    gap: 10,
  },
  cameraButton: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 9,
    minHeight: 50,
    backgroundColor: NITOSI_COLORS.obsidian,
    borderRadius: NITOSI_RADII.md,
    paddingVertical: 13,
    paddingHorizontal: 16,
  },
  cameraButtonText: {
    fontSize: 15,
    fontWeight: '700',
    color: NITOSI_COLORS.bone,
  },
  galleryButton: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    minHeight: 48,
    backgroundColor: NITOSI_COLORS.white,
    borderWidth: 1.5,
    borderColor: NITOSI_COLORS.borderStrong,
    borderRadius: NITOSI_RADII.md,
    paddingVertical: 12,
    paddingHorizontal: 16,
  },
  galleryButtonText: {
    fontSize: 14,
    fontWeight: '700',
    color: NITOSI_COLORS.obsidian,
  },
  specNote: {
    marginTop: 12,
    fontSize: 11,
    fontWeight: '500',
    color: NITOSI_COLORS.muted,
    textAlign: 'center',
  },
  previewCard: {
    backgroundColor: NITOSI_COLORS.white,
    borderWidth: 1.5,
    borderColor: NITOSI_COLORS.boneBorder,
    borderRadius: NITOSI_RADII.lg,
    overflow: 'hidden',
  },
  previewImage: {
    width: '100%',
    height: 220,
    backgroundColor: NITOSI_COLORS.bone,
  },
  previewMetaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 14,
    paddingTop: 12,
    paddingBottom: 10,
  },
  statusRow: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
  },
  statusLabel: {
    flex: 1,
    fontSize: 13,
    fontWeight: '700',
    color: NITOSI_COLORS.obsidian,
  },
  progressTrack: {
    height: 4,
    marginHorizontal: 14,
    marginBottom: 10,
    backgroundColor: NITOSI_COLORS.bone,
    borderRadius: 2,
    overflow: 'hidden',
  },
  progressFill: {
    height: '100%',
    backgroundColor: NITOSI_COLORS.terracotta,
  },
  previewActions: {
    flexDirection: 'row',
    gap: 8,
    paddingHorizontal: 14,
    paddingBottom: 14,
  },
  actionSecondary: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    minHeight: 44,
    backgroundColor: NITOSI_COLORS.boneElevated,
    borderWidth: 1,
    borderColor: NITOSI_COLORS.boneBorder,
    borderRadius: NITOSI_RADII.sm,
    paddingHorizontal: 10,
  },
  actionSecondaryText: {
    fontSize: 13,
    fontWeight: '700',
    color: NITOSI_COLORS.obsidian,
  },
  actionRemove: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 5,
    minHeight: 44,
    backgroundColor: NITOSI_COLORS.redBg,
    borderRadius: NITOSI_RADII.sm,
    paddingHorizontal: 12,
  },
  actionRemoveText: {
    fontSize: 13,
    fontWeight: '700',
    color: NITOSI_COLORS.red,
  },
  errorBox: {
    marginTop: 10,
    backgroundColor: NITOSI_COLORS.redBg,
    borderWidth: 1,
    borderColor: 'rgba(184, 51, 42, 0.35)',
    borderRadius: NITOSI_RADII.sm,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  errorText: {
    fontSize: 13,
    fontWeight: '600',
    color: NITOSI_COLORS.red,
    lineHeight: 18,
  },
});
