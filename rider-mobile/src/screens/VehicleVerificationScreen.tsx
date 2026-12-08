import React, { useState } from 'react';
import { ActivityIndicator, Image, ScrollView, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import * as ImagePicker from 'expo-image-picker';
import { NITOSI_COLORS } from '../theme/tokens';
import { riderApi } from '../lib/api';
import type { RiderDocument, RiderProfile } from '../types';

interface VehicleVerificationScreenProps {
  rider: RiderProfile;
  documents: RiderDocument[];
  onRefresh: () => Promise<void>;
  onLogout: () => Promise<void>;
}

export function VehicleVerificationScreen({
  rider,
  documents,
  onRefresh,
  onLogout,
}: VehicleVerificationScreenProps) {
  const [selectedUri, setSelectedUri] = useState<string | null>(null);
  const [selectedMime, setSelectedMime] = useState<'image/jpeg' | 'image/png' | 'image/webp'>('image/jpeg');
  const [uploading, setUploading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const pickImage = async (fromCamera: boolean) => {
    setError(null);
    if (fromCamera) {
      const perm = await ImagePicker.requestCameraPermissionsAsync();
      if (perm.status !== 'granted') {
        setError('Camera permission is required to photograph your motorcycle.');
        return;
      }
    } else {
      const perm = await ImagePicker.requestMediaLibraryPermissionsAsync();
      if (perm.status !== 'granted') {
        setError('Photo library access is required to choose a motorcycle photograph.');
        return;
      }
    }

    const result = fromCamera
      ? await ImagePicker.launchCameraAsync({ mediaTypes: ['images'], quality: 0.75 })
      : await ImagePicker.launchImageLibraryAsync({ mediaTypes: ['images'], quality: 0.75 });

    if (result.canceled || !result.assets[0]) return;
    const asset = result.assets[0];
    const mime =
      asset.mimeType === 'image/png'
        ? 'image/png'
        : asset.mimeType === 'image/webp'
          ? 'image/webp'
          : 'image/jpeg';

    setSelectedUri(asset.uri);
    setSelectedMime(mime);
    setUploading(true);
    try {
      await riderApi.uploadVehiclePhotoFromUri(
        asset.uri,
        mime,
        asset.fileName || `motorcycle-${rider.plateNumber || 'proof'}.jpg`,
      );
      await onRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to upload motorcycle photo.');
    } finally {
      setUploading(false);
    }
  };

  const handleSubmitVerification = async () => {
    setError(null);
    setSubmitting(true);
    try {
      await riderApi.submitVerification();
      await onRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not submit verification.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <ScrollView style={styles.root} contentContainerStyle={styles.container}>
      <Text style={styles.kicker}>MANDATORY VEHICLE VERIFICATION</Text>
      <Text style={styles.title}>Motorcycle Ownership Proof</Text>
      <Text style={styles.subtitle}>
        Upload a clear photograph showing your motorcycle ({rider.vehicleModel} · {rider.plateNumber}) and registration plate. Documents remain strictly private to Nítòsí operations.
      </Text>

      {rider.verificationStatus === 'REJECTED' && rider.rejectionReason ? (
        <View style={styles.rejectBanner}>
          <Text style={styles.rejectTitle}>Previous Submission Returned</Text>
          <Text style={styles.rejectBody}>{rider.rejectionReason}</Text>
        </View>
      ) : null}

      <View style={styles.card}>
        {selectedUri ? (
          <Image source={{ uri: selectedUri }} style={styles.preview} resizeMode="cover" />
        ) : (
          <View style={styles.placeholderBox}>
            <Text style={styles.placeholderText}>
              {documents.length > 0
                ? `${documents[0].originalFilename} uploaded (${Math.round(documents[0].sizeBytes / 1024)} KB)`
                : 'No motorcycle photograph uploaded yet'}
            </Text>
          </View>
        )}

        <View style={styles.btnRow}>
          <TouchableOpacity style={styles.pickBtn} onPress={() => pickImage(true)} disabled={uploading}>
            <Text style={styles.pickBtnText}>Take Photo</Text>
          </TouchableOpacity>
          <TouchableOpacity style={styles.pickBtn} onPress={() => pickImage(false)} disabled={uploading}>
            <Text style={styles.pickBtnText}>Choose Photo</Text>
          </TouchableOpacity>
        </View>

        {uploading ? (
          <View style={styles.statusRow}>
            <ActivityIndicator color={NITOSI_COLORS.terracotta} />
            <Text style={styles.statusText}>Validating & encrypting private upload ({selectedMime})...</Text>
          </View>
        ) : null}

        {error ? <Text style={styles.errorText}>{error}</Text> : null}

        <TouchableOpacity
          style={[styles.submitBtn, documents.length === 0 && styles.disabledBtn]}
          onPress={handleSubmitVerification}
          disabled={documents.length === 0 || submitting || uploading}
        >
          {submitting ? (
            <ActivityIndicator color={NITOSI_COLORS.bone} />
          ) : (
            <Text style={styles.submitBtnText}>Submit for Administrative Approval</Text>
          )}
        </TouchableOpacity>
      </View>

      <TouchableOpacity style={styles.logoutBtn} onPress={onLogout}>
        <Text style={styles.logoutText}>Sign Out</Text>
      </TouchableOpacity>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: NITOSI_COLORS.bone },
  container: { padding: 20, paddingBottom: 40 },
  kicker: { fontSize: 11, fontWeight: '700', letterSpacing: 1.2, color: NITOSI_COLORS.terracotta, marginBottom: 6 },
  title: { fontSize: 26, fontWeight: '700', color: NITOSI_COLORS.obsidian },
  subtitle: { fontSize: 14, color: NITOSI_COLORS.charcoal, marginTop: 6, marginBottom: 16, lineHeight: 20 },
  rejectBanner: {
    backgroundColor: NITOSI_COLORS.redBg,
    borderWidth: 1,
    borderColor: NITOSI_COLORS.red,
    borderRadius: 8,
    padding: 12,
    marginBottom: 14,
  },
  rejectTitle: { color: NITOSI_COLORS.red, fontWeight: '700', fontSize: 13, marginBottom: 4 },
  rejectBody: { color: NITOSI_COLORS.obsidian, fontSize: 13 },
  card: {
    backgroundColor: NITOSI_COLORS.boneElevated,
    borderWidth: 1,
    borderColor: NITOSI_COLORS.border,
    borderRadius: 10,
    padding: 16,
  },
  preview: { width: '100%', height: 220, borderRadius: 8, marginBottom: 12 },
  placeholderBox: {
    height: 160,
    borderRadius: 8,
    borderWidth: 1,
    borderStyle: 'dashed',
    borderColor: NITOSI_COLORS.border,
    justifyContent: 'center',
    alignItems: 'center',
    padding: 16,
    marginBottom: 12,
    backgroundColor: NITOSI_COLORS.white,
  },
  placeholderText: { color: NITOSI_COLORS.charcoal, fontSize: 13, textAlign: 'center' },
  btnRow: { flexDirection: 'row', gap: 10 },
  pickBtn: {
    flex: 1,
    backgroundColor: NITOSI_COLORS.white,
    borderWidth: 1,
    borderColor: NITOSI_COLORS.border,
    borderRadius: 8,
    paddingVertical: 13,
    alignItems: 'center',
  },
  pickBtnText: { color: NITOSI_COLORS.obsidian, fontWeight: '700', fontSize: 14 },
  statusRow: { flexDirection: 'row', alignItems: 'center', gap: 10, marginTop: 12 },
  statusText: { color: NITOSI_COLORS.charcoal, fontSize: 13 },
  errorText: { color: NITOSI_COLORS.red, fontSize: 13, fontWeight: '600', marginTop: 10 },
  submitBtn: {
    marginTop: 16,
    backgroundColor: NITOSI_COLORS.obsidian,
    borderRadius: 8,
    paddingVertical: 15,
    alignItems: 'center',
  },
  disabledBtn: { opacity: 0.45 },
  submitBtnText: { color: NITOSI_COLORS.bone, fontSize: 15, fontWeight: '700' },
  logoutBtn: { marginTop: 22, alignItems: 'center', paddingVertical: 10 },
  logoutText: { color: NITOSI_COLORS.muted, fontWeight: '600', fontSize: 14 },
});
