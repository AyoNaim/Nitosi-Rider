import React from 'react';
import { Platform, StyleSheet, Text, View } from 'react-native';
import Svg, { Circle, Path, Rect } from 'react-native-svg';
import { NITOSI_COLORS, NITOSI_FONTS } from '../theme/tokens';

interface NitosiRiderMarkProps {
  size?: number;
  variant?: 'dark' | 'light';
}

/**
 * Vector emblem derived directly from Nítòsí's original brand mark (`public/favicon.svg`)
 * and `rider-mobile/assets/nitosi-rider-icon.svg`.
 */
export function NitosiRiderMark({ size = 44, variant = 'dark' }: NitosiRiderMarkProps) {
  const frameFill = variant === 'light' ? NITOSI_COLORS.boneElevated : NITOSI_COLORS.obsidian;
  const routeStroke = variant === 'light' ? NITOSI_COLORS.obsidian : NITOSI_COLORS.bone;
  const destCenterFill = variant === 'light' ? NITOSI_COLORS.boneElevated : NITOSI_COLORS.obsidian;
  const destFill = variant === 'light' ? NITOSI_COLORS.sageDark : NITOSI_COLORS.sage;

  return (
    <Svg width={size} height={size} viewBox="0 0 512 512" fill="none">
      <Rect width={512} height={512} rx={112} fill={frameFill} />
      <Path
        d="M158 334V198C158 176 184 166 199 182L313 324C328 340 354 330 354 308V184"
        stroke={routeStroke}
        strokeWidth={34}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <Path
        d="M196 130C238 96 292 102 325 134"
        stroke={NITOSI_COLORS.terracotta}
        strokeWidth={22}
        strokeLinecap="round"
      />
      <Path
        d="M302 136L329 138L327 111"
        stroke={NITOSI_COLORS.terracotta}
        strokeWidth={20}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <Circle cx={158} cy={346} r={28} fill={NITOSI_COLORS.terracotta} />
      <Circle cx={158} cy={346} r={9} fill={NITOSI_COLORS.bone} />
      <Circle cx={354} cy={176} r={28} fill={destFill} />
      <Circle cx={354} cy={176} r={9} fill={destCenterFill} />
    </Svg>
  );
}

interface NitosiRiderLogoProps {
  size?: 'sm' | 'md' | 'lg';
  layout?: 'horizontal' | 'vertical';
  showSubtitle?: boolean;
}

export function NitosiRiderLogo({
  size = 'md',
  layout = 'horizontal',
  showSubtitle = false,
}: NitosiRiderLogoProps) {
  const isVertical = layout === 'vertical';
  const markSize = size === 'sm' ? 36 : size === 'lg' ? (isVertical ? 64 : 50) : 44;
  const wordSize = size === 'sm' ? 20 : size === 'lg' ? 27 : 24;
  const wordLineHeight = Math.round(wordSize * 1.15);
  const ruleHeight = Math.round(wordSize * 0.68);

  return (
    <View style={[styles.lockup, isVertical && styles.lockupVertical]}>
      <NitosiRiderMark size={markSize} />
      <View style={[styles.wordStack, isVertical && styles.wordStackVertical]}>
        <View style={[styles.wordRow, isVertical && styles.wordRowVertical]}>
          <Text
            style={[
              styles.wordmark,
              { fontSize: wordSize, lineHeight: wordLineHeight },
            ]}
          >
            Nítòsí
          </Text>
          <View style={[styles.riderRule, { height: ruleHeight }]}>
            <Text style={styles.riderLabel}>RIDER</Text>
          </View>
        </View>
        {showSubtitle ? (
          <Text style={[styles.subtitle, isVertical && styles.subtitleVertical]}>
            Osogbo Courier Network
          </Text>
        ) : null}
      </View>
    </View>
  );
}

/**
 * Clean official-proportion Google 'G' mark rendered in crisp SVG for the Sign-In button.
 */
export function GoogleMarkIcon({ size = 18 }: { size?: number }) {
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none">
      <Path
        d="M21.805 12.23c0-.72-.065-1.41-.185-2.07H12v3.92h5.49a4.69 4.69 0 0 1-2.035 3.08v2.56h3.295c1.925-1.775 3.055-4.39 3.055-7.49Z"
        fill="#4285F4"
      />
      <Path
        d="M12 22c2.755 0 5.065-.91 6.75-2.47l-3.295-2.56c-.915.615-2.085.98-3.455.98-2.655 0-4.905-1.79-5.71-4.2H2.89v2.64A10 10 0 0 0 12 22Z"
        fill="#34A853"
      />
      <Path
        d="M6.29 13.75A5.99 5.99 0 0 1 5.975 12c0-.61.105-1.2.315-1.75V7.61H2.89A10 10 0 0 0 2 12c0 1.61.385 3.135.89 4.39l3.4-2.64Z"
        fill="#FBBC05"
      />
      <Path
        d="M12 6.05c1.5 0 2.845.515 3.905 1.525l2.93-2.93C17.06 2.99 14.75 2 12 2A10 10 0 0 0 2.89 7.61l3.4 2.64c.805-2.41 3.055-4.2 5.71-4.2Z"
        fill="#EA4335"
      />
    </Svg>
  );
}

const androidTextFix = Platform.OS === 'android' ? { includeFontPadding: false } : {};

const styles = StyleSheet.create({
  lockup: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  lockupVertical: {
    flexDirection: 'column',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 14,
  },
  wordStack: {
    justifyContent: 'center',
  },
  wordStackVertical: {
    alignItems: 'center',
  },
  wordRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 9,
  },
  wordRowVertical: {
    justifyContent: 'center',
  },
  wordmark: {
    ...androidTextFix,
    fontFamily: NITOSI_FONTS.bold,
    fontWeight: '700',
    color: NITOSI_COLORS.obsidian,
    letterSpacing: -0.5,
  },
  riderRule: {
    borderLeftWidth: 1.5,
    borderLeftColor: NITOSI_COLORS.terracotta,
    paddingLeft: 9,
    justifyContent: 'center',
    marginTop: Platform.OS === 'android' ? 1 : 0,
  },
  riderLabel: {
    ...androidTextFix,
    fontFamily: NITOSI_FONTS.medium,
    fontSize: 11,
    lineHeight: 14,
    fontWeight: '700',
    letterSpacing: 1.8,
    color: NITOSI_COLORS.terracottaDark,
  },
  subtitle: {
    ...androidTextFix,
    fontFamily: NITOSI_FONTS.regular,
    fontSize: 12.5,
    lineHeight: 16,
    fontWeight: '400',
    color: NITOSI_COLORS.muted,
    marginTop: 4,
  },
  subtitleVertical: {
    textAlign: 'center',
  },
});
