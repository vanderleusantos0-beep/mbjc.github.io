import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Web Bluetooth und Geolocation brauchen HTTPS (localhost ist ausgenommen).
// BASE_PATH wird nur beim GitHub-Pages-Build gesetzt (z. B. /repo-name/); lokal bleibt es '/'.
export default defineConfig({ base: process.env.BASE_PATH ?? '/', plugins: [react()], server: { host: true } });
