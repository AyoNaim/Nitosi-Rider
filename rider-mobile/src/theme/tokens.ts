import { Platform, type TextStyle, type ViewStyle } from 'react-native';

export const NITOSI_COLORS = {
  bone: '#EDE9DF',
  boneElevated: '#F5F2EA',
  boneSubtle: '#E4DFD3',
  boneBorder: '#D9D3C4',
  obsidian: '#22221F',
  obsidianSoft: '#2E2E29',
  charcoal: '#45443F',
  muted: '#6E6C65',
  sage: '#B7C5A5',
  sageDark: '#3F6232',
  sageBg: '#E7EFE3',
  terracotta: '#B86B49',
  terracottaDark: '#8F4C30',
  terracottaSoft: '#F6EAE3',
  amber: '#C48A2D',
  amberDark: '#8F5E10',
  amberBg: '#F9EEDB',
  red: '#B8332A',
  redBg: '#FBE8E6',
  border: 'rgba(34, 34, 31, 0.11)',
  borderStrong: 'rgba(34, 34, 31, 0.24)',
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
  md: 12,
  lg: 16,
  xl: 22,
  pill: 999,
} as const;

const SANS_STACK = Platform.select({
  ios: 'System',
  android: 'sans-serif',
  default: 'system-ui',
});

const MONO_STACK = Platform.select({
  ios: 'Menlo',
  android: 'monospace',
  default: 'monospace',
});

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
    fontFamily: SANS_STACK,
    fontSize: 11,
    fontWeight: '700',
    lineHeight: 15,
    letterSpacing: 0.9,
    textTransform: 'uppercase',
    color: NITOSI_COLORS.terracottaDark,
  },
  titleHero: {
    fontFamily: SANS_STACK,
    fontSize: 26,
    fontWeight: '700',
    lineHeight: 31,
    letterSpacing: -0.5,
    color: NITOSI_COLORS.obsidian,
  },
  titleSection: {
    fontFamily: SANS_STACK,
    fontSize: 18,
    fontWeight: '700',
    lineHeight: 23,
    letterSpacing: -0.25,
    color: NITOSI_COLORS.obsidian,
  },
  cardTitle: {
    fontFamily: SANS_STACK,
    fontSize: 15,
    fontWeight: '700',
    lineHeight: 20,
    letterSpacing: -0.15,
    color: NITOSI_COLORS.obsidian,
  },
  body: {
    fontFamily: SANS_STACK,
    fontSize: 14,
    fontWeight: '400',
    lineHeight: 20,
    color: NITOSI_COLORS.charcoal,
  },
  bodyStrong: {
    fontFamily: SANS_STACK,
    fontSize: 14,
    fontWeight: '600',
    lineHeight: 20,
    color: NITOSI_COLORS.obsidian,
  },
  label: {
    fontFamily: SANS_STACK,
    fontSize: 13,
    fontWeight: '700',
    lineHeight: 18,
    letterSpacing: 0.1,
    color: NITOSI_COLORS.obsidian,
  },
  helper: {
    fontFamily: SANS_STACK,
    fontSize: 12,
    fontWeight: '500',
    lineHeight: 17,
    color: NITOSI_COLORS.muted,
  },
  metricLg: {
    fontFamily: SANS_STACK,
    fontSize: 26,
    fontWeight: '800',
    lineHeight: 30,
    letterSpacing: -0.5,
    fontVariant: ['tabular-nums'],
    color: NITOSI_COLORS.obsidian,
  },
  metric: {
    fontFamily: SANS_STACK,
    fontSize: 18,
    fontWeight: '700',
    lineHeight: 22,
    letterSpacing: -0.2,
    fontVariant: ['tabular-nums'],
    color: NITOSI_COLORS.obsidian,
  },
  mono: {
    fontFamily: MONO_STACK,
    fontSize: 12.5,
    fontWeight: '600',
    lineHeight: 17,
    letterSpacing: 0.2,
    color: NITOSI_COLORS.obsidian,
  },
};

export const NITOSI_SHADOWS: Record<'card' | 'floating' | 'sheet', ViewStyle> = {
  card: Platform.select<ViewStyle>({
    ios: {
      shadowColor: '#191916',
      shadowOffset: { width: 0, height: 2 },
      shadowOpacity: 0.06,
      shadowRadius: 8,
    },
    android: {
      elevation: 2,
    },
    default: {
      shadowColor: '#191916',
      shadowOffset: { width: 0, height: 2 },
      shadowOpacity: 0.06,
      shadowRadius: 8,
    },
  })!,
  floating: Platform.select<ViewStyle>({
    ios: {
      shadowColor: '#141412',
      shadowOffset: { width: 0, height: 6 },
      shadowOpacity: 0.12,
      shadowRadius: 16,
    },
    android: {
      elevation: 8,
    },
    default: {
      shadowColor: '#141412',
      shadowOffset: { width: 0, height: 6 },
      shadowOpacity: 0.12,
      shadowRadius: 16,
    },
  })!,
  sheet: Platform.select<ViewStyle>({
    ios: {
      shadowColor: '#141412',
      shadowOffset: { width: 0, height: -4 },
      shadowOpacity: 0.14,
      shadowRadius: 18,
    },
    android: {
      elevation: 12,
    },
    default: {
      shadowColor: '#141412',
      shadowOffset: { width: 0, height: -4 },
      shadowOpacity: 0.14,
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
