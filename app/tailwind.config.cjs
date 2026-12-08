/** @type {import('tailwindcss').Config} */
module.exports = {
  content: ['./index.html', './src/**/*.{ts,tsx}'],
  theme: {
    extend: {
      colors: {
        canvas: '#0E0F10',
        surface: '#191B1E',
        'surface-alt': '#24272C',
        rule: '#30343B',
        ink: '#F3F2EE',
        muted: '#9EA2AA',
        vermilion: '#DE623D',
        cobalt: '#5E9ED6',
        umber: '#A69086',
      },
      fontFamily: {
        display: ['"Space Grotesk"', 'system-ui', 'sans-serif'],
        sans: ['"DM Sans"', 'system-ui', 'sans-serif'],
        mono: ['"IBM Plex Mono"', 'ui-monospace', 'monospace'],
      },
      borderRadius: {
        none: '0px',
        crisp: '2px',
      },
      transitionTimingFunction: {
        detent: 'cubic-bezier(0.12, 0.88, 0.20, 1.00)',
      },
    },
  },
  plugins: [],
};
