import React from 'react';

interface BrandMarkProps {
  size?: number;
  className?: string;
}

/**
 * Bespoke PulsePM negative-space glyph: two stepped architectural titanium
 * shoulders carving a Gaussian bell centered over a Glacier Cobalt axial
 * equilibrium datum line and Signal Vermilion spot meridian peak marker.
 */
export const BrandMark: React.FC<BrandMarkProps> = ({ size = 26, className = '' }) => (
  <svg
    viewBox="0 0 32 32"
    width={size}
    height={size}
    fill="none"
    aria-hidden="true"
    className={className}
  >
    <rect
      x="0.75"
      y="0.75"
      width="30.5"
      height="30.5"
      rx="2"
      fill="#191B1E"
      stroke="#E8E6E0"
      strokeOpacity="0.22"
      strokeWidth="1"
    />
    <path
      d="M4 6H14.5V8.2C12.1 8.8 11.2 12.6 10.2 16.6C9.2 20.5 7.9 23.2 4 23.8V6Z"
      fill="#E8E6E0"
      fillOpacity="0.16"
    />
    <path
      d="M17.5 6H28V23.8C24.1 23.2 22.8 20.5 21.8 16.6C20.8 12.6 19.9 8.8 17.5 8.2V6Z"
      fill="#E8E6E0"
      fillOpacity="0.16"
    />
    <path
      d="M4 23.8C7.9 23.2 9.2 20.5 10.2 16.6C11.2 12.6 12.1 8.8 14.5 8.2"
      stroke="#E8E6E0"
      strokeWidth="1.5"
      strokeLinecap="square"
    />
    <path
      d="M28 23.8C24.1 23.2 22.8 20.5 21.8 16.6C20.8 12.6 19.9 8.8 17.5 8.2"
      stroke="#E8E6E0"
      strokeWidth="1.5"
      strokeLinecap="square"
    />
    <path
      d="M4 6H14.5M17.5 6H28"
      stroke="#E8E6E0"
      strokeOpacity="0.45"
      strokeWidth="1"
    />
    <rect x="4" y="25.8" width="24" height="1.5" fill="#5E9ED6" />
    <rect x="15.2" y="4.5" width="1.6" height="9.2" fill="#DE623D" />
  </svg>
);
