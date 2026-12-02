import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    // ../shared holds the form validation rules used by both the server and this app
    fs: { allow: ['..'] },
    proxy: { '/api': 'http://localhost:4000' },
  },
});
