import { defineConfig } from "@playwright/test";

// Full-stack end-to-end tests: the built page talks to the REAL backend (FastAPI, embedded workers,
// Postgres, Redis Streams) over HTTP and the WebSocket. Nothing is intercepted. The mock planner
// and mock LLM keep it offline and free. The fast, mocked-socket tests stay in playwright.config.ts.
//
// Needs Postgres and Redis on localhost with the schema loaded (docker compose up -d), then:
//   npm run e2e:fullstack            (PYTHON=path/to/python if `python` is not the project's venv)
const API = `http://127.0.0.1:${process.env.E2E_API_PORT ?? "8000"}`;
const WEB = "http://localhost:4174";

export default defineConfig({
  testDir: "e2e-fullstack",
  timeout: 90_000,
  expect: { timeout: 20_000 },
  retries: process.env.CI ? 1 : 0,
  // One shared backend, so the tests run one after another.
  workers: 1,
  fullyParallel: false,
  // reducedMotion keeps the 2D map (software WebGL for the 3D town is slow on a 2-core runner).
  // CHROMIUM_PATH: use another Chromium binary when Playwright's own browser is not installed.
  use: {
    baseURL: WEB,
    trace: "retain-on-failure",
    contextOptions: { reducedMotion: "reduce" },
    launchOptions: { executablePath: process.env.CHROMIUM_PATH || undefined },
  },
  outputDir: "test-results/fullstack",
  webServer: [
    {
      // The launcher reads the same E2E_API_PORT as the browser and API assertions.
      command: `${process.env.PYTHON ?? "python"} scripts/e2e_backend.py`,
      cwd: "..",
      url: `${API}/health`,
      reuseExistingServer: false, // always a clean database
      timeout: 60_000,
    },
    {
      command: "npm run build -- --outDir dist-fullstack && npx vite preview --outDir dist-fullstack --port 4174 --strictPort",
      url: WEB,
      reuseExistingServer: !process.env.CI,
      env: { VITE_API_URL: API },
      timeout: 120_000,
    },
  ],
});
