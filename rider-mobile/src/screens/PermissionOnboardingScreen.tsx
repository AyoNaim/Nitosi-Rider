import React, { useEffect, useState } from 'react';
import { Linking, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import * as Location from 'expo-location';
import * as Notifications from 'expo-notifications';
import { NITOSI_COLORS } from '../theme/tokens';
import { useNotify } from '../notifications';

interface PermissionOnboardingScreenProps {
  onPermissionsReady: () => void;
}

export function PermissionOnboardingScreen({ onPermissionsReady }: PermissionOnboardingScreenProps) {
  const notify = useNotify();
  const [fgGranted, setFgGranted] = useState(false);
  const [bgGranted, setBgGranted] = useState(false);
  const [notifGranted, setNotifGranted] = useState(false);
  const [permanentlyDenied, setPermanentlyDenied] = useState(false);

  const checkAll = async (notifyIfIncomplete = false) => {
    const fg = await Location.getForegroundPermissionsAsync();
    const bg = await Location.getBackgroundPermissionsAsync();
    const notif = await Notifications.getPermissionsAsync();
    setFgGranted(fg.status === 'granted');
    setBgGranted(bg.status === 'granted');
    setNotifGranted(notif.status === 'granted');
    const blocked = (fg.status === 'denied' && !fg.canAskAgain) || (bg.status === 'denied' && !bg.canAskAgain);
    if (blocked) {
      setPermanentlyDenied(true);
    }
    if (fg.status === 'granted' && bg.status === 'granted') {
      notify.dismissByKey('permission-incomplete');
      onPermissionsReady();
      return;
    }
    if (notifyIfIncomplete) {
      notify.warning('Allow foreground and background location ("Always") to go online.', {
        dedupeKey: 'permission-incomplete',
        action: blocked ? { label: 'Settings', onPress: () => { Linking.openSettings().catch(() => {}); } } : undefined,
      });
    }
  };

  useEffect(() => {
    checkAll(false).catch(() => {});
  }, []);

  const requestSequence = async () => {
    const fg = await Location.requestForegroundPermissionsAsync();
    setFgGranted(fg.status === 'granted');
    if (fg.status !== 'granted') {
      if (!fg.canAskAgain) setPermanentlyDenied(true);
      notify.warning('Location permission is required to navigate pickups and drop-offs.', {
        dedupeKey: 'permission-incomplete',
        action: !fg.canAskAgain
          ? { label: 'Settings', onPress: () => { Linking.openSettings().catch(() => {}); } }
          : undefined,
      });
      return;
    }

    const bg = await Location.requestBackgroundPermissionsAsync();
    setBgGranted(bg.status === 'granted');
    if (bg.status !== 'granted' && !bg.canAskAgain) {
      setPermanentlyDenied(true);
    }

    const notif = await Notifications.requestPermissionsAsync();
    setNotifGranted(notif.status === 'granted');

    if (fg.status === 'granted' && bg.status === 'granted') {
      notify.success('Permissions enabled.', { dedupeKey: 'permission-incomplete' });
      onPermissionsReady();
    } else {
      notify.warning('Select "Allow all the time" for background location to receive dispatch offers.', {
        dedupeKey: 'permission-incomplete',
        action: !bg.canAskAgain
          ? { label: 'Settings', onPress: () => { Linking.openSettings().catch(() => {}); } }
          : undefined,
      });
    }
  };

  return (
    <View style={styles.root}>
      <View style={styles.card}>
        <Text style={styles.kicker}>OPERATIONAL SAFETY & DISPATCH</Text>
        <Text style={styles.title}>Location & Alert Access</Text>
        <Text style={styles.body}>
          Nítòsí only tracks your GPS while you are Online or fulfilling an active delivery. Going Offline stops background location updates immediately.
        </Text>

        <View style={styles.permList}>
          <Text style={styles.permItem}>
            {fgGranted ? '✓' : '○'} Foreground Location — navigates you to Osogbo pharmacies, kitchens, and customers.
          </Text>
          <Text style={styles.permItem}>
            {bgGranted ? '✓' : '○'} Background Location (Always Allow) — keeps live customer tracking & SOS coordinates active when your screen locks on the bike.
          </Text>
          <Text style={styles.permItem}>
            {notifGranted ? '✓' : '○'} Notifications — alerts you immediately when a delivery offer or rescue dispatch arrives.
          </Text>
        </View>

        {permanentlyDenied ? (
          <TouchableOpacity style={styles.primaryBtn} onPress={() => Linking.openSettings()}>
            <Text style={styles.primaryBtnText}>Open Android App Settings</Text>
          </TouchableOpacity>
        ) : (
          <TouchableOpacity style={styles.primaryBtn} onPress={requestSequence}>
            <Text style={styles.primaryBtnText}>Grant Required Permissions</Text>
          </TouchableOpacity>
        )}

        <TouchableOpacity style={styles.secondaryBtn} onPress={() => checkAll(true)}>
          <Text style={styles.secondaryBtnText}>Re-check Permission Status</Text>
        </TouchableOpacity>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: NITOSI_COLORS.bone, justifyContent: 'center', padding: 20 },
  card: {
    backgroundColor: NITOSI_COLORS.boneElevated,
    borderWidth: 1,
    borderColor: NITOSI_COLORS.border,
    borderRadius: 10,
    padding: 20,
  },
  kicker: { fontSize: 11, fontWeight: '700', letterSpacing: 1.2, color: NITOSI_COLORS.terracotta, marginBottom: 6 },
  title: { fontSize: 24, fontWeight: '700', color: NITOSI_COLORS.obsidian, marginBottom: 8 },
  body: { fontSize: 14, lineHeight: 20, color: NITOSI_COLORS.charcoal, marginBottom: 16 },
  permList: { gap: 10, marginBottom: 20 },
  permItem: { fontSize: 13, lineHeight: 19, color: NITOSI_COLORS.obsidian },
  primaryBtn: { backgroundColor: NITOSI_COLORS.obsidian, borderRadius: 8, paddingVertical: 15, alignItems: 'center' },
  primaryBtnText: { color: NITOSI_COLORS.bone, fontSize: 14, fontWeight: '700' },
  secondaryBtn: {
    marginTop: 10,
    borderWidth: 1,
    borderColor: NITOSI_COLORS.border,
    borderRadius: 8,
    paddingVertical: 13,
    alignItems: 'center',
  },
  secondaryBtnText: { color: NITOSI_COLORS.charcoal, fontSize: 14, fontWeight: '600' },
});
