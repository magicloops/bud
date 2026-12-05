import { execSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import path from 'path'
import tailwindcss from '@tailwindcss/vite'
import { defineConfig, loadEnv } from 'vite'
import react from '@vitejs/plugin-react'
import { TanStackRouterVite } from '@tanstack/router-plugin/vite'

function gitDescribe(): string {
  // Mirrors the daemon's BUD_BUILD_DESCRIBE: tag + commits-since + short SHA
  // (+ -dirty), e.g. "v0.1.13-2-g2a57857". Best-effort — builds outside a
  // git checkout fall back to "unknown".
  try {
    const describe = execSync('git describe --tags --long --always --dirty', {
      encoding: 'utf8',
    }).trim()
    if (!/^v\d+\.\d+\.\d+/.test(describe)) {
      // Shallow/tagless checkouts (CI, Render) reach no release tag and
      // `--always` yields a bare SHA — surface it in the build log so the
      // deploy pipeline (render.yaml fetches tags first) can be checked.
      console.warn(`[build-info] no release tag reachable from this checkout; build tag is "${describe}"`)
    }
    return describe
  } catch {
    console.warn('[build-info] git describe failed; build tag is "unknown"')
    return 'unknown'
  }
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '')
  const proxyTarget = env.VITE_API_PROXY_TARGET ?? 'http://localhost:3000'
  // `pnpm dev:https` serves the app over TLS with the local mkcert certificate.
  // Vite stays on HTTP/1.1 because it proxies; the API and event streams go
  // straight to the service, which speaks HTTP/2 (VITE_API_BASE_URL).
  const tls = env.BUD_DEV_TLS_CERT_FILE && env.BUD_DEV_TLS_KEY_FILE
    ? { cert: readFileSync(env.BUD_DEV_TLS_CERT_FILE), key: readFileSync(env.BUD_DEV_TLS_KEY_FILE) }
    : undefined

  return {
    define: {
      __BUD_WEB_BUILD__: JSON.stringify(gitDescribe()),
    },
    plugins: [
      // TanStack Router must be before react plugin
      TanStackRouterVite({
        target: 'react',
        autoCodeSplitting: true,
      }),
      react(),
      tailwindcss()
    ],
    resolve: {
      alias: {
        '@': path.resolve(__dirname, './src')
      }
    },
    server: {
      ...(tls ? { https: tls } : {}),
      proxy: {
        '/.well-known': {
          target: proxyTarget,
          changeOrigin: true,
          xfwd: true
        },
        '/v1/events': {
          target: proxyTarget,
          changeOrigin: true,
          xfwd: true
        },
        '/v1/diagnostics': {
          target: proxyTarget,
          changeOrigin: true,
          xfwd: true
        },
        '/api': {
          target: proxyTarget,
          changeOrigin: true,
          xfwd: true
        },
        // Daemon media attaches through the public app origin, including HTTP dev.
        '/ws': {
          target: proxyTarget,
          changeOrigin: true,
          xfwd: true,
          ws: true
        },
        '/term': {
          target: proxyTarget,
          changeOrigin: true,
          xfwd: true,
          ws: true
        }
      }
    }
  }
})
