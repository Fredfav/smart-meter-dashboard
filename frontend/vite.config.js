import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// https://vitejs.dev/config/
export default defineConfig({
  plugins: [react()],
  server: {
    proxy: {
      // Any request to '/api' will be forwarded to your Azure Function
      '/api': {
        target: 'https://leafy-smart-meters-ff.azurewebsites.net',
        changeOrigin: true, // This is essential for the proxy to work
        secure: false,
      },
    }
  }
})