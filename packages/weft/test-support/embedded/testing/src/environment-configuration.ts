import { environmentalist, secret } from '@lostgradient/environmentalist';
import type { Source } from '@lostgradient/environmentalist/types';
import { z } from 'zod';

const schema = z.object({
  browserFixtureManifest: z.string().optional().meta({ env: 'BROWSER_FIXTURE_MANIFEST' }),
  // The fixture host's origin, which a browser suite's Playwright configuration sets.
  browserFixtureUrl: z.string().optional().meta({ env: 'BROWSER_FIXTURE_URL' }),
  cinderBrowserPilotOnly: z.string().optional().meta({ env: 'CINDER_BROWSER_PILOT_ONLY' }),
  cinderTestComponents: z.string().optional().meta({ env: 'CINDER_TEST_COMPONENTS' }),
  cinderUpdateSeamAudit: z
    .string()
    .optional()
    .transform((value) => value === '1')
    .meta({ env: 'CINDER_UPDATE_SEAM_AUDIT' }),
  cinderUpdateSnapshots: z
    .string()
    .optional()
    .transform((value) => value === '1')
    .meta({ env: 'CINDER_UPDATE_SNAPSHOTS' }),
  cinderVisualCaptureDirectory: z
    .string()
    .optional()
    .meta({ env: 'CINDER_VISUAL_CAPTURE_DIRECTORY' }),
  cinderVisualDiff: z.string().optional().meta({ env: 'CINDER_VISUAL_DIFF' }),
  corvidaeNodeBinary: z.string().optional().meta({ env: 'CORVIDAE_NODE_BINARY' }),
  nodeEnv: z.string().optional().meta({ env: 'NODE_ENV' }),
  path: z.string().optional().meta({ env: 'PATH' }),
  testWorkerIndex: z.string().optional().meta({ env: 'TEST_WORKER_INDEX' }),
  weftBrowserSmoke: z.string().optional().meta({ env: 'WEFT_BROWSER_SMOKE' }),
  weftTestPostgresUrl: secret(z.string().optional()).meta({ env: 'WEFT_TEST_POSTGRES_URL' }),
});

const environmentSource: Source = {
  id: 'corvidae-testing-process-env',
  kind: 'string',
  load: () => loadEnvironment(),
  loadSync: () => loadEnvironment(),
};

function loadEnvironment() {
  const values: Record<string, string> = {};
  const keyByEnvironmentName: Record<string, string> = {
    BROWSER_FIXTURE_MANIFEST: 'browserFixtureManifest',
    BROWSER_FIXTURE_URL: 'browserFixtureUrl',
    CINDER_BROWSER_PILOT_ONLY: 'cinderBrowserPilotOnly',
    CINDER_TEST_COMPONENTS: 'cinderTestComponents',
    CINDER_UPDATE_SEAM_AUDIT: 'cinderUpdateSeamAudit',
    CINDER_UPDATE_SNAPSHOTS: 'cinderUpdateSnapshots',
    CINDER_VISUAL_CAPTURE_DIRECTORY: 'cinderVisualCaptureDirectory',
    CINDER_VISUAL_DIFF: 'cinderVisualDiff',
    CORVIDAE_NODE_BINARY: 'corvidaeNodeBinary',
    NODE_ENV: 'nodeEnv',
    PATH: 'path',
    TEST_WORKER_INDEX: 'testWorkerIndex',
    WEFT_BROWSER_SMOKE: 'weftBrowserSmoke',
    WEFT_TEST_POSTGRES_URL: 'weftTestPostgresUrl',
  };
  for (const [name, key] of Object.entries(keyByEnvironmentName)) {
    const value = typeof process === 'undefined' ? undefined : process.env[name];
    if (value !== undefined) values[key] = value;
  }
  return Object.keys(values).length === 0 ? undefined : { values, location: 'process.env' };
}

/** Environment inherited by a browser child when no explicit launch environment is supplied. */
export function browserChildEnvironment(): Record<string, string> {
  return Object.fromEntries(
    Object.entries(process.env).flatMap(([name, value]) =>
      value === undefined ? [] : [[name, value]],
    ),
  );
}

/** Resolve the testing package's process configuration at the point of use. */
export function environmentConfiguration() {
  return environmentalist.sync({
    name: 'corvidae-testing',
    schema,
    sources: [environmentSource, 'defaults'],
    argv: [],
    coerce: false,
  });
}
