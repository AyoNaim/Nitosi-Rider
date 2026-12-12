import React, { useEffect, useState } from 'react';
import { Linking, StyleSheet, Text, View } from 'react-native';
import * as Location from 'expo-location';
import * as Notifications from 'expo-notifications';
import { CheckCircle2, Circle } from 'lucide-react-native';
import {
  NITOSI_COLORS,
  NITOSI_SPACING,
  NITOSI_TYPOGRAPHY,
} from '../theme/tokens';
import { useNotify } from '../notifications';
import { ActionButton, HairlineSurface } from '../components/ui';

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

  const rows = [
    {
      granted: fgGranted,
      title: 'Foreground Location',
      desc: 'Navigates you to Osogbo pharmacies, kitchens, and customers.',
    },
    {
      granted: bgGranted,
      title: 'Background Location (Always Allow)',
      desc: 'Keeps live customer tracking and SOS coordinates active when your screen locks.',
    },
    {
      granted: notifGranted,
      title: 'Dispatch Notifications',
      desc: 'Alerts you immediately when a delivery offer or rescue dispatch arrives.',
    },
  ];

  return (
    <View style={styles.root}>
      <HairlineSurface style={styles.card}>
        <Text style={NITOSI_TYPOGRAPHY.eyebrow}>OPERATIONAL SAFETY & DISPATCH</Text>
        <Text style={[NITOSI_TYPOGRAPHY.titleHero, styles.title]}>Location & Alert Access</Text>
        <Text style={[NITOSI_TYPOGRAPHY.body, styles.body]}>
          Nítòsí only tracks your GPS while you are Online or fulfilling an active delivery. Going Offline stops background updates immediately.
        </Text>

        <View style={styles.permList}>
          {rows.map((item) => (
            <View key={item.title} style={styles.permRow}>
              <View style={styles.permIcon}>
                {item.granted ? (
                  <CheckCircle2 size={18} color={NITOSI_COLORS.sageDark} strokeWidth={2.2} />
                ) : (
                  <Circle size={18} color={NITOSI_COLORS.muted} strokeWidth={2} />
                )}
              </View>
              <View style={styles.permTextCol}>
                <Text style={NITOSI_TYPOGRAPHY.bodyStrong}>{item.title}</Text>
                <Text style={NITOSI_TYPOGRAPHY.helper}>{item.desc}</Text>
              </View>
            </View>
          ))}
        </View>

        <View style={styles.actions}>
          {permanentlyDenied ? (
            <ActionButton
              label="Open Android App Settings"
              onPress={() => {
                Linking.openSettings().catch(() => {});
              }}
              variant="primary"
            />
          ) : (
            <ActionButton
              label="Grant Required Permissions"
              onPress={() => {
                requestSequence().catch(() => {});
              }}
              variant="primary"
            />
          )}

          <ActionButton
            label="Re-check Permission Status"
            onPress={() => {
              checkAll(true).catch(() => {});
            }}
            variant="secondary"
            size="sm"
          />
        </View>
      </HairlineSurface>
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: NITOSI_COLORS.bone,
    justifyContent: 'center',
    padding: NITOSI_SPACING.xl,
  },
  card: {
    padding: NITOSI_SPACING.xl,
  },
  title: {
    marginTop: 6,
    marginBottom: 8,
  },
  body: {
    marginBottom: 18,
  },
  permList: {
    gap: 14,
    marginBottom: 22,
  },
  permRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 11,
  },
  permIcon: {
    paddingTop: 2,
  },
  permTextCol: {
    flex: 1,
    gap: 2,
  },
  actions: {
    gap: 10,
  },
});
