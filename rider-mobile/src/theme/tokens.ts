import { Platform, type TextStyle, type ViewStyle } from 'react-native';

export const NITOSI_COLORS = {
  bone: '#EDE9DF',
  boneElevated: '#F5F2EA',
  boneSubtle: '#E4DFD3',
  boneBorder: '#D9D3C4',
  obsidian: '#22221F',
  obsidianSoft: '#2E2E29',
  charcoal: '#45443F',
  muted: '#66645D',
  sage: '#B7C5A5',
  sageDark: '#36582A',
  sageBg: '#E7EFE3',
  terracotta: '#B86B49',
  terracottaDark: '#8B482C',
  terracottaSoft: '#F6EAE3',
  amber: '#C48A2D',
  amberDark: '#87570C',
  amberBg: '#F9EEDB',
  red: '#B8332A',
  redBg: '#FBE8E6',
  border: 'rgba(34, 34, 31, 0.11)',
  borderStrong: 'rgba(34, 34, 31, 0.22)',
  scrim: 'rgba(20, 20, 18, 0.48)',
  white: '#FFFFFF',
} as const;

export const NITOSI_SPACING = {
  xs: 4,
  sm: 8,
  md: 12,
  lg: 16,
  xl: 20,
  xxl: 24,
  xxxl: 32,
} as const;

export const NITOSI_RADII = {
  sm: 8,
  md: 10,
  lg: 14,
  xl: 20,
  pill: 999,
} as const;

const SANS_REGULAR = Platform.select({
  ios: 'System',
  android: 'sans-serif',
  default: 'system-ui',
});

const SANS_MEDIUM = Platform.select({
  ios: 'System',
  android: 'sans-serif-medium',
  default: 'system-ui',
});

const SANS_BOLD = Platform.select({
  ios: 'System',
  android: 'sans-serif',
  default: 'system-ui',
});

const MONO_STACK = Platform.select({
  ios: 'Menlo',
  android: 'monospace',
  default: 'monospace',
});

export const NITOSI_FONTS = {
  regular: SANS_REGULAR,
  medium: SANS_MEDIUM,
  bold: SANS_BOLD,
  mono: MONO_STACK,
} as const;

const ANDROID_TEXT_BASE: TextStyle = Platform.OS === 'android' ? { includeFontPadding: false } : {};

export const NITOSI_TYPOGRAPHY: Record<
  | 'eyebrow'
  | 'titleHero'
  | 'titleSection'
  | 'cardTitle'
  | 'body'
  | 'bodyStrong'
  | 'label'
  | 'helper'
  | 'metricLg'
  | 'metric'
  | 'mono',
  TextStyle
> = {
  eyebrow: {
    ...ANDROID_TEXT_BASE,
    fontFamily: SANS_MEDIUM,
    fontSize: 11,
    fontWeight: Platform.OS === 'android' ? '600' : '700',
    lineHeight: 15,
    letterSpacing: 1.0,
    textTransform: 'uppercase',
    color: NITOSI_COLORS.terracottaDark,
  },
  titleHero: {
    ...ANDROID_TEXT_BASE,
    fontFamily: SANS_MEDIUM,
    fontSize: 25,
    fontWeight: '700',
    lineHeight: 30,
    letterSpacing: -0.45,
    color: NITOSI_COLORS.obsidian,
  },
  titleSection: {
    ...ANDROID_TEXT_BASE,
    fontFamily: SANS_MEDIUM,
    fontSize: 18,
    fontWeight: Platform.OS === 'android' ? '600' : '700',
    lineHeight: 23,
    letterSpacing: -0.25,
    color: NITOSI_COLORS.obsidian,
  },
  cardTitle: {
    ...ANDROID_TEXT_BASE,
    fontFamily: SANS_MEDIUM,
    fontSize: 15,
    fontWeight: '600',
    lineHeight: 20,
    letterSpacing: -0.15,
    color: NITOSI_COLORS.obsidian,
  },
  body: {
    ...ANDROID_TEXT_BASE,
    fontFamily: SANS_REGULAR,
    fontSize: 14,
    fontWeight: '400',
    lineHeight: 20,
    color: NITOSI_COLORS.charcoal,
  },
  bodyStrong: {
    ...ANDROID_TEXT_BASE,
    fontFamily: SANS_MEDIUM,
    fontSize: 14,
    fontWeight: '600',
    lineHeight: 20,
    color: NITOSI_COLORS.obsidian,
  },
  label: {
    ...ANDROID_TEXT_BASE,
    fontFamily: SANS_MEDIUM,
    fontSize: 13,
    fontWeight: '600',
    lineHeight: 18,
    letterSpacing: 0.05,
    color: NITOSI_COLORS.obsidian,
  },
  helper: {
    ...ANDROID_TEXT_BASE,
    fontFamily: SANS_REGULAR,
    fontSize: 12,
    fontWeight: '400',
    lineHeight: 17,
    color: NITOSI_COLORS.muted,
  },
  metricLg: {
    ...ANDROID_TEXT_BASE,
    fontFamily: SANS_BOLD,
    fontSize: 25,
    fontWeight: '700',
    lineHeight: 30,
    letterSpacing: -0.5,
    fontVariant: ['tabular-nums'],
    color: NITOSI_COLORS.obsidian,
  },
  metric: {
    ...ANDROID_TEXT_BASE,
    fontFamily: SANS_MEDIUM,
    fontSize: 17,
    fontWeight: '700',
    lineHeight: 21,
    letterSpacing: -0.2,
    fontVariant: ['tabular-nums'],
    color: NITOSI_COLORS.obsidian,
  },
  mono: {
    ...ANDROID_TEXT_BASE,
    fontFamily: MONO_STACK,
    fontSize: 12,
    fontWeight: '600',
    lineHeight: 17,
    letterSpacing: 0.2,
    fontVariant: ['tabular-nums'],
    color: NITOSI_COLORS.obsidian,
  },
};

export const NITOSI_SHADOWS: Record<'card' | 'floating' | 'sheet', ViewStyle> = {
  card: Platform.select<ViewStyle>({
    ios: {
      shadowColor: '#191916',
      shadowOffset: { width: 0, height: 2 },
      shadowOpacity: 0.05,
      shadowRadius: 8,
    },
    android: {
      elevation: 2,
    },
    default: {
      shadowColor: '#191916',
      shadowOffset: { width: 0, height: 2 },
      shadowOpacity: 0.05,
      shadowRadius: 8,
    },
  })!,
  floating: Platform.select<ViewStyle>({
    ios: {
      shadowColor: '#141412',
      shadowOffset: { width: 0, height: 6 },
      shadowOpacity: 0.11,
      shadowRadius: 16,
    },
    android: {
      elevation: 7,
    },
    default: {
      shadowColor: '#141412',
      shadowOffset: { width: 0, height: 6 },
      shadowOpacity: 0.11,
      shadowRadius: 16,
    },
  })!,
  sheet: Platform.select<ViewStyle>({
    ios: {
      shadowColor: '#141412',
      shadowOffset: { width: 0, height: -4 },
      shadowOpacity: 0.13,
      shadowRadius: 18,
    },
    android: {
      elevation: 12,
    },
    default: {
      shadowColor: '#141412',
      shadowOffset: { width: 0, height: -4 },
      shadowOpacity: 0.13,
      shadowRadius: 18,
    },
  })!,
};

export const OSOGBO_DEFAULT_CENTER: [number, number] = [4.552, 7.7725];

export const OSOGBO_AREAS = [
  'Oke-Fia',
  'Olaiya',
  'Oja Oba',
  'Alekuwodo',
  'Dada Estate',
  'Ring Road / Lameco',
  'Osunjela',
] as const;

export const MAPLIBRE_STYLE_URL =
  process.env.EXPO_PUBLIC_MAPLIBRE_STYLE_URL || 'https://tiles.openfreemap.org/styles/liberty';
