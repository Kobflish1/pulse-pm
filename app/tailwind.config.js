/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{ts,tsx}'],
  theme: {
    extend: {
      colors: {
        linen: {
          canvas: '#e9e3d7',
          folio: '#f3efe6',
          well: '#ece6da',
          paper: '#fdfcf9',
          rule: '#d8d0c1',
        },
        ink: {
          primary: '#16191d',
          secondary: '#2f3640',
          muted: '#4f5762',
          subtle: '#626b77',
        },
        atelier: {
          emerald: '#0b6652',
          emeraldDeep: '#084e3e',
          emeraldTint: '#e5f2ee',
          cobalt: '#1d3f8a',
          cobaltTint: '#e8eef9',
          vermilion: '#b83525',
          vermilionTint: '#faeae7',
          ochre: '#8f580a',
          ochreTint: '#f8f0df',
        },
      },
      fontFamily: {
        display: ['Fraunces', 'Iowan Old Style', 'Georgia', 'ui-serif', 'serif'],
        sans: ['Plus Jakarta Sans', 'ui-sans-serif', 'system-ui', '-apple-system', 'sans-serif'],
        mono: ['JetBrains Mono', 'ui-monospace', 'SFMono-Regular', 'Menlo', 'monospace'],
      },
      boxShadow: {
        paper: '0 1px 2px rgba(22, 25, 29, 0.05), 0 8px 24px -14px rgba(22, 25, 29, 0.14)',
        paperLift: '0 2px 6px rgba(22, 25, 29, 0.06), 0 14px 32px -14px rgba(22, 25, 29, 0.18)',
        insetFolio: 'inset 0 1px 2px rgba(22, 25, 29, 0.05)',
        activeRing: '0 0 0 2px rgba(11, 102, 82, 0.85), 0 6px 18px -10px rgba(11, 102, 82, 0.35)',
        headerDrop: '0 4px 20px -12px rgba(22, 25, 29, 0.14)',
      },
    },
  },
  plugins: [],
};
