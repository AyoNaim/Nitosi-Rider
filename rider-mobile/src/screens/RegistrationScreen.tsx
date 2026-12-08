import React, { useState } from 'react';
import {
  ActivityIndicator,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { NITOSI_COLORS, OSOGBO_AREAS } from '../theme/tokens';
import { riderApi } from '../lib/api';

interface RegistrationScreenProps {
  onRegistered: () => Promise<void>;
  onBackToLogin: () => void;
}

export function RegistrationScreen({ onRegistered, onBackToLogin }: RegistrationScreenProps) {
  const [fullName, setFullName] = useState('');
  const [email, setEmail] = useState('');
  const [phone, setPhone] = useState('');
  const [password, setPassword] = useState('');
  const [residentialAddress, setResidentialAddress] = useState('');
  const [operatingArea, setOperatingArea] = useState<string>(OSOGBO_AREAS[0]);
  const [plateNumber, setPlateNumber] = useState('');
  const [vehicleModel, setVehicleModel] = useState('Bajaj Boxer BM150');
  const [emergencyContactName, setEmergencyContactName] = useState('');
  const [emergencyContactPhone, setEmergencyContactPhone] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async () => {
    setError(null);
    setLoading(true);
    try {
      await riderApi.registerRider({
        fullName,
        email,
        phone,
        password,
        residentialAddress,
        operatingArea,
        plateNumber,
        vehicleModel,
        emergencyContactName,
        emergencyContactPhone,
      });
      await onRegistered();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to register rider account.');
    } finally {
      setLoading(false);
    }
  };

  return (
    <ScrollView style={styles.root} contentContainerStyle={styles.container}>
      <TouchableOpacity onPress={onBackToLogin}>
        <Text style={styles.backLink}>← Back to Rider Sign In</Text>
      </TouchableOpacity>
      <Text style={styles.title}>Rider Onboarding</Text>
      <Text style={styles.subtitle}>
        Register your Osogbo motorcycle courier details. Next you will upload photographic proof of motorcycle ownership.
      </Text>

      <View style={styles.card}>
        <Text style={styles.sectionLabel}>1. Rider Identity & Contact</Text>
        <TextInput style={styles.input} placeholder="Full legal name" value={fullName} onChangeText={setFullName} />
        <TextInput
          style={styles.input}
          placeholder="Email address"
          autoCapitalize="none"
          keyboardType="email-address"
          value={email}
          onChangeText={setEmail}
        />
        <TextInput style={styles.input} placeholder="Phone (+234 80...)" keyboardType="phone-pad" value={phone} onChangeText={setPhone} />
        <TextInput style={styles.input} placeholder="Password (min 8 chars)" secureTextEntry value={password} onChangeText={setPassword} />
        <TextInput
          style={styles.input}
          placeholder="Residential street address in Osogbo"
          value={residentialAddress}
          onChangeText={setResidentialAddress}
        />

        <Text style={styles.sectionLabel}>2. Primary Operating Area</Text>
        <View style={styles.areaGrid}>
          {OSOGBO_AREAS.map((area) => (
            <TouchableOpacity
              key={area}
              style={[styles.areaBtn, operatingArea === area && styles.areaBtnActive]}
              onPress={() => setOperatingArea(area)}
            >
              <Text style={[styles.areaText, operatingArea === area && styles.areaTextActive]}>{area}</Text>
            </TouchableOpacity>
          ))}
        </View>

        <Text style={styles.sectionLabel}>3. Approved Delivery Vehicle (Motorcycle Only)</Text>
        <TextInput
          style={styles.input}
          placeholder="Plate number (e.g. OSG-214-QA)"
          autoCapitalize="characters"
          value={plateNumber}
          onChangeText={setPlateNumber}
        />
        <TextInput
          style={styles.input}
          placeholder="Motorcycle model (e.g. Bajaj Boxer BM150)"
          value={vehicleModel}
          onChangeText={setVehicleModel}
        />

        <Text style={styles.sectionLabel}>4. Emergency Contact</Text>
        <TextInput
          style={styles.input}
          placeholder="Emergency contact full name"
          value={emergencyContactName}
          onChangeText={setEmergencyContactName}
        />
        <TextInput
          style={styles.input}
          placeholder="Emergency contact phone"
          keyboardType="phone-pad"
          value={emergencyContactPhone}
          onChangeText={setEmergencyContactPhone}
        />

        {error ? <Text style={styles.errorText}>{error}</Text> : null}

        <TouchableOpacity style={styles.primaryBtn} onPress={handleSubmit} disabled={loading}>
          {loading ? (
            <ActivityIndicator color={NITOSI_COLORS.bone} />
          ) : (
            <Text style={styles.primaryBtnText}>Create Rider Profile & Continue</Text>
          )}
        </TouchableOpacity>
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: NITOSI_COLORS.bone },
  container: { padding: 20, paddingBottom: 40 },
  backLink: { color: NITOSI_COLORS.terracotta, fontWeight: '700', fontSize: 14, marginBottom: 14 },
  title: { fontSize: 28, fontWeight: '700', color: NITOSI_COLORS.obsidian },
  subtitle: { fontSize: 14, color: NITOSI_COLORS.charcoal, marginTop: 6, marginBottom: 16, lineHeight: 20 },
  card: {
    backgroundColor: NITOSI_COLORS.boneElevated,
    borderWidth: 1,
    borderColor: NITOSI_COLORS.border,
    borderRadius: 10,
    padding: 16,
  },
  sectionLabel: { fontSize: 13, fontWeight: '700', color: NITOSI_COLORS.obsidian, marginTop: 14, marginBottom: 8 },
  input: {
    backgroundColor: NITOSI_COLORS.white,
    borderWidth: 1,
    borderColor: NITOSI_COLORS.border,
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 11,
    fontSize: 14,
    marginBottom: 8,
    color: NITOSI_COLORS.obsidian,
  },
  areaGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginBottom: 8 },
  areaBtn: {
    borderWidth: 1,
    borderColor: NITOSI_COLORS.border,
    borderRadius: 6,
    paddingHorizontal: 10,
    paddingVertical: 8,
    backgroundColor: NITOSI_COLORS.white,
  },
  areaBtnActive: { backgroundColor: NITOSI_COLORS.obsidian, borderColor: NITOSI_COLORS.obsidian },
  areaText: { fontSize: 12, fontWeight: '600', color: NITOSI_COLORS.charcoal },
  areaTextActive: { color: NITOSI_COLORS.bone },
  errorText: { color: NITOSI_COLORS.red, fontSize: 13, fontWeight: '600', marginTop: 8 },
  primaryBtn: {
    marginTop: 16,
    backgroundColor: NITOSI_COLORS.obsidian,
    borderRadius: 8,
    paddingVertical: 15,
    alignItems: 'center',
  },
  primaryBtnText: { color: NITOSI_COLORS.bone, fontSize: 15, fontWeight: '700' },
});
