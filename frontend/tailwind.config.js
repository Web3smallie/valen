/** @type {import('tailwindcss').Config} */
export default {
  content: [
    './index.html',
    './src/**/*.{js,ts,jsx,tsx}',
  ],
  theme: {
    extend: {
      colors: {
        valen: {
          bg: '#070410',
          surface: 'rgba(196,160,255,0.07)',
          'surface-strong': 'rgba(196,160,255,0.12)',
          'surface-muted': '#150E2B',
          ink: '#F5F1FC',
          'ink-2': '#CFC3EC',
          muted: '#9C8DC4',
          subtle: '#6A5C93',
          accent: '#8B3FF2',
          'accent-hover': '#A35CFF',
          'accent-dim': 'rgba(139,63,242,0.20)',
          highlight: '#E879F9',
          success: '#4dd68c',
          danger: '#f06b78',
          warning: '#f5a623',
        },
      },
      fontFamily: {
        display: ['Space Grotesk', 'sans-serif'],
        body: ['DM Sans', 'sans-serif'],
        mono: ['JetBrains Mono', 'Menlo', 'monospace'],
      },
      backgroundImage: {
        'valen-gradient': 'linear-gradient(180deg, #070410 0%, #0C0722 55%, #150B33 100%)',
      },
    },
  },
  plugins: [],
}

