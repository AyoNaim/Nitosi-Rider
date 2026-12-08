import * as Notifications from 'expo-notifications';
import { Platform } from 'react-native';

Notifications.setNotificationHandler({
  handleNotification: async () => ({
    shouldShowAlert: true,
    shouldPlaySound: true,
    shouldSetBadge: true,
    shouldShowBanner: true,
    shouldShowList: true,
  }),
});

export async function setupAndroidNotificationChannels(): Promise<void> {
  if (Platform.OS !== 'android') return;
  await Notifications.setNotificationChannelAsync('nitosi-offers', {
    name: 'Delivery Offers',
    importance: Notifications.AndroidImportance.MAX,
    vibrationPattern: [0, 300, 150, 300],
    sound: 'default',
    lightColor: '#B86B49',
  });
  await Notifications.setNotificationChannelAsync('nitosi-sos', {
    name: 'Emergency & Rescue Alerts',
    importance: Notifications.AndroidImportance.MAX,
    vibrationPattern: [0, 500, 200, 500],
    sound: 'default',
    lightColor: '#B8332A',
  });
}

export async function triggerLocalOfferNotification(params: {
  offerId: string;
  orderNumber: string;
  businessName: string;
  pickupMinutes: number;
  isEmergencyRescue: boolean;
}): Promise<void> {
  const perm = await Notifications.getPermissionsAsync();
  if (perm.status !== 'granted') return;

  await Notifications.scheduleNotificationAsync({
    content: {
      title: params.isEmergencyRescue
        ? `URGENT Rescue Dispatch · ${params.orderNumber}`
        : `New Delivery Offer · ${params.orderNumber}`,
      body: `Pickup at ${params.businessName} (${params.pickupMinutes} min ride). Tap to review and accept.`,
      data: { offerId: params.offerId },
      sound: 'default',
    },
    trigger: null,
  });
}
