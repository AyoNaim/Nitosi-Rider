import React, { useState } from 'react';
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { NITOSI_COLORS } from '../theme/tokens';
import { riderApi } from '../lib/api';
import { startGoogleOAuthFlow } from '../lib/authClient';

interface AuthScreenProps {
  onSignedIn: () => Promise<void>;
  onNavigateRegister: () => void;
}

export function AuthScreen({ onSignedIn, onNavigateRegister }: AuthScreenProps) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handlePasswordLogin = async () => {
    setError(null);
    if (!email.trim() || !password) {
      setError('Enter your rider email and password.');
      return;
    }
    setLoading(true);
    try {
      await riderApi.login(email.trim(), password);
      await onSignedIn();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to sign in.');
    } finally {
      setLoading(false);
    }
  };

  const handleGoogleLogin = async () => {
    setError(null);
    setLoading(true);
    try {
      const outcome = await startGoogleOAuthFlow();
      if (!outcome.ok) {
        setError(outcome.error || 'Google sign-in did not complete.');
      } else {
        await onSignedIn();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Google sign-in error.');
    } finally {
      setLoading(false);
    }
  };

  return (
    <KeyboardAvoidingView
      style={styles.root}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
    >
      <ScrollView contentContainerStyle={styles.container} keyboardShouldPersistTaps="handled">
        <View style={styles.brandBlock}>
          <Text style={styles.brandTag}>OSOGBO COURIER DISPATCH</Text>
          <Text style={styles.title}>Nítòsí Rider</Text>
          <Text style={styles.subtitle}>
            Dedicated dispatch and delivery navigation for approved Nítòsí motorcycle riders.
          </Text>
        </View>

        <View style={styles.card}>
          <Text style={styles.label}>Rider Email</Text>
          <TextInput
            style={styles.input}
            placeholder="rider.name@nitosi.ng"
            placeholderTextColor={NITOSI_COLORS.muted}
            autoCapitalize="none"
            keyboardType="email-address"
            value={email}
            onChangeText={setEmail}
          />

          <Text style={styles.label}>Password</Text>
          <TextInput
            style={styles.input}
            placeholder="Minimum 8 characters"
            placeholderTextColor={NITOSI_COLORS.muted}
            secureTextEntry
            value={password}
            onChangeText={setPassword}
          />

          {error ? (
            <View style={styles.errorBox}>
              <Text style={styles.errorText}>{error}</Text>
            </View>
          ) : null}

          <TouchableOpacity
            style={styles.primaryBtn}
            onPress={handlePasswordLogin}
            disabled={loading}
          >
            {loading ? (
              <ActivityIndicator color={NITOSI_COLORS.bone} />
            ) : (
              <Text style={styles.primaryBtnText}>Sign In to Rider Dispatch</Text>
            )}
          </TouchableOpacity>

          <TouchableOpacity
            style={styles.secondaryBtn}
            onPress={handleGoogleLogin}
            disabled={loading}
          >
            <Text style={styles.secondaryBtnText}>Continue with Google</Text>
          </TouchableOpacity>
        </View>

        <TouchableOpacity style={styles.registerLink} onPress={onNavigateRegister} disabled={loading}>
          <Text style={styles.registerText}>New motorcycle courier in Osogbo? </Text>
          <Text style={styles.registerAction}>Apply as a Rider</Text>
        </TouchableOpacity>
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: NITOSI_COLORS.bone },
  container: { flexGrow: 1, justifyContent: 'center', padding: 20 },
  brandBlock: { marginBottom: 24 },
  brandTag: {
    fontSize: 11,
    fontWeight: '700',
    letterSpacing: 1.4,
    color: NITOSI_COLORS.terracotta,
    marginBottom: 6,
  },
  title: { fontSize: 34, fontWeight: '700', color: NITOSI_COLORS.obsidian, marginBottom: 8 },
  subtitle: { fontSize: 15, lineHeight: 22, color: NITOSI_COLORS.charcoal },
  card: {
    backgroundColor: NITOSI_COLORS.boneElevated,
    borderWidth: 1,
    borderColor: NITOSI_COLORS.border,
    borderRadius: 10,
    padding: 18,
  },
  label: { fontSize: 13, fontWeight: '600', color: NITOSI_COLORS.obsidian, marginBottom: 6, marginTop: 10 },
  input: {
    backgroundColor: NITOSI_COLORS.white,
    borderWidth: 1,
    borderColor: NITOSI_COLORS.border,
    borderRadius: 8,
    paddingHorizontal: 14,
    paddingVertical: 12,
    fontSize: 15,
    color: NITOSI_COLORS.obsidian,
  },
  errorBox: {
    marginTop: 12,
    backgroundColor: NITOSI_COLORS.redBg,
    borderWidth: 1,
    borderColor: NITOSI_COLORS.red,
    borderRadius: 6,
    padding: 10,
  },
  errorText: { color: NITOSI_COLORS.red, fontSize: 13, fontWeight: '600' },
  primaryBtn: {
    marginTop: 18,
    backgroundColor: NITOSI_COLORS.obsidian,
    borderRadius: 8,
    paddingVertical: 15,
    alignItems: 'center',
  },
  primaryBtnText: { color: NITOSI_COLORS.bone, fontSize: 15, fontWeight: '700' },
  secondaryBtn: {
    marginTop: 10,
    backgroundColor: NITOSI_COLORS.bone,
    borderWidth: 1,
    borderColor: NITOSI_COLORS.border,
    borderRadius: 8,
    paddingVertical: 14,
    alignItems: 'center',
  },
  secondaryBtnText: { color: NITOSI_COLORS.obsidian, fontSize: 15, fontWeight: '600' },
  registerLink: { flexDirection: 'row', justifyContent: 'center', marginTop: 22 },
  registerText: { color: NITOSI_COLORS.charcoal, fontSize: 14 },
  registerAction: { color: NITOSI_COLORS.terracotta, fontSize: 14, fontWeight: '700' },
});
