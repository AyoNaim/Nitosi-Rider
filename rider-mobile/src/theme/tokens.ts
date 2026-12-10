export const NITOSI_COLORS = {
  bone: '#EDE9DF',
  boneElevated: '#F5F2EA',
  boneBorder: '#DDD7C9',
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
  amberBg: '#F9EEDB',
  red: '#B8332A',
  redBg: '#FBE8E6',
  border: 'rgba(34, 34, 31, 0.14)',
  borderStrong: 'rgba(34, 34, 31, 0.28)',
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
  xl: 20,
  pill: 999,
} as const;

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
