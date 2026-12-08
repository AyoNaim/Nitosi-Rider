import { useId } from 'react';

interface NitosiMarkProps {
  variant?: 'dark' | 'light';
  size?: number;
  className?: string;
  title?: string;
}

export function NitosiMark({
  variant = 'dark',
  size = 32,
  className = '',
  title = 'Nítòsí brand mark',
}: NitosiMarkProps) {
  const titleId = useId();
  const frameFill = variant === 'light' ? '#EDE9DF' : '#22221F';
  const routeStroke = variant === 'light' ? '#22221F' : '#EDE9DF';
  const arcStroke = '#B86B49';
  const originFill = '#B86B49';
  const destFill = variant === 'light' ? '#2C4A2B' : '#B7C5A5';

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 40 40"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      role="img"
      aria-labelledby={titleId}
      className={`shrink-0 ${className}`}
    >
      <title id={titleId}>{title}</title>
      <rect width="40" height="40" rx="10" fill={frameFill} />
      <path
        d="M11 26V14.5C11 12.8 13.1 12 14.3 13.2L25.7 26.8C26.9 28 29 27.2 29 25.5V14"
        stroke={routeStroke}
        strokeWidth="2.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M14.5 11.5C18.5 8.5 24 9.5 27.2 13"
        stroke={arcStroke}
        strokeWidth="2.2"
        strokeLinecap="round"
      />
      <circle cx="11" cy="27" r="3" fill={originFill} />
      <circle cx="29" cy="13" r="3" fill={destFill} />
    </svg>
  );
}
