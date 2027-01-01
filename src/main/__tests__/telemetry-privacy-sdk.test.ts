import * as zlib from 'zlib';

// Uses the REAL posthog-node SDK with a stubbed Electron net.fetch to verify
// actual serialized outgoing payloads and opt-out transport blocking.

let mockConsent = 'on';

jest.mock('electron', () => ({
  app: {
    getPath: (name: string) => {
      if (name === 'home') return '/Users/jane_secret_user';
      if (name === 'userData')
        return '/Users/jane_secret_user/Library/Application Support/scigetapp';
      return '/tmp';
    },
    getVersion: () => '2.3.4',
    isPackaged: true,
    isReady: () => true,
    whenReady: () => Promise.resolve()
  },
  nativeTheme: { shouldUseDarkColors: false },
  net: { fetch: jest.fn() }
}));

jest.mock('../config/settings', () => {
  const actual = jest.requireActual('../config/settings');
  return {
    ...actual,
    userSettings: {
      getValue: jest.fn((key: string) => {
        if (key === 'telemetryConsent') return mockConsent;
        if (key === 'engineType') return 'docker';
        if (key === 'cvmfsMode') return 'false';
        if (key === 'startupMode') return 'welcome-page';
        if (key === 'defaultWorkingDirectory')
          return '/Users/jane_secret_user/PatientStudy';
        if (key === 'serverEnvVars')
          return { MY_API_TOKEN: 'super_secret_env_value_999' };
        return '';
      }),
      setValue: jest.fn(),
      save: jest.fn()
    }
  };
});

jest.mock('../config/storagePath', () => ({
  getNeurodesktopStoragePath: () =>
    '/Users/jane_secret_user/neurodesktop-storage'
}));

async function decodeBody(options: any): Promise<string> {
  const body = options?.body;
  if (!body) {
    return '';
  }
  if (typeof body === 'string') {
    return body;
  }
  let buf: Buffer;
  if (Buffer.isBuffer(body)) {
    buf = body;
  } else if (typeof body.arrayBuffer === 'function') {
    buf = Buffer.from(await body.arrayBuffer());
  } else {
    buf = Buffer.from(body);
  }
  try {
    return zlib.gunzipSync(buf).toString('utf8');
  } catch {
    return buf.toString('utf8');
  }
}

describe('Real posthog-node SDK privacy & lifecycle contract', () => {
  const previousKey = process.env.POSTHOG_API_KEY;
  const previousHost = process.env.POSTHOG_HOST;

  beforeEach(() => {
    mockConsent = 'on';
    process.env.POSTHOG_API_KEY = 'phc_test_project_token';
    process.env.POSTHOG_HOST = 'https://posthog.example';
    const electronFetch = require('electron').net.fetch as jest.Mock;
    electronFetch.mockReset();
    electronFetch.mockResolvedValue({
      status: 200,
      ok: true,
      text: async () => JSON.stringify({ status: 1 }),
      json: async () => ({ status: 1 })
    });
  });

  afterAll(() => {
    if (previousKey === undefined) {
      delete process.env.POSTHOG_API_KEY;
    } else {
      process.env.POSTHOG_API_KEY = previousKey;
    }
    if (previousHost === undefined) {
      delete process.env.POSTHOG_HOST;
    } else {
      process.env.POSTHOG_HOST = previousHost;
    }
  });

  it('scrubs usernames, paths, tokens, URLs, env values, and stack frame modules from real SDK $exception batches', async () => {
    const electronFetch = require('electron').net.fetch as jest.Mock;

    await jest.isolateModulesAsync(async () => {
      const telemetry = require('../telemetry');
      telemetry.initTelemetry();
      telemetry.captureAppStarted();

      const err = new Error(
        'Failed loading /Users/jane_secret_user/PatientStudy/scan.nii at https://private.lab.edu/hub?token=jlab:srvr:abc999xyz with super_secret_env_value_999 and Bearer SecretBearerToken12345'
      );
      err.stack =
        'Error: ' +
        err.message +
        '\n    at launchContainer (C:\\Users\\jane_secret_user\\AppData\\Local\\Programs\\ScigetApp\\resources\\app.asar\\build\\out\\main\\main.js:123:45)\n    at externalFn (/Users/jane_secret_user/custom_plugin/index.js:10:2)';

      telemetry.captureException(err, {
        sourceEvent: 'local_session_started',
        stage: 'container_start',
        failureReason: 'container_start_failed',
        handled: false,
        level: 'fatal'
      });

      // Wait briefly for PostHog's async exception stack enrichment before flushing
      await new Promise(resolve => setTimeout(resolve, 100));
      await telemetry.closeTelemetry(2000);
    });

    expect(electronFetch).toHaveBeenCalled();
    const decoded = await Promise.all(
      electronFetch.mock.calls.map(([, opts]: [string, any]) =>
        decodeBody(opts)
      )
    );
    const allPayloads = decoded.join('\n');

    // Must contain our events and structured $exception_list
    expect(allPayloads).toContain('app_started');
    expect(allPayloads).toContain('$exception');
    expect(allPayloads).toContain('$exception_list');
    expect(allPayloads).toContain('$process_person_profile');
    expect(allPayloads).toContain('app:///build/out/main/main.js');

    // Must NEVER contain any planted secrets or user paths
    expect(allPayloads).not.toContain('jane_secret_user');
    expect(allPayloads).not.toContain('PatientStudy');
    expect(allPayloads).not.toContain('private.lab.edu');
    expect(allPayloads).not.toContain('abc999xyz');
    expect(allPayloads).not.toContain('super_secret_env_value_999');
    expect(allPayloads).not.toContain('SecretBearerToken12345');
    expect(allPayloads).not.toContain('custom_plugin');
  });

  it('sends zero network requests when consent is withdrawn after events are queued', async () => {
    const electronFetch = require('electron').net.fetch as jest.Mock;

    await jest.isolateModulesAsync(async () => {
      const telemetry = require('../telemetry');
      telemetry.initTelemetry();
      telemetry.captureMiniAppSelection('neurodesk', 'local');
      telemetry.captureLocalSessionStartup('docker', false);

      // Withdraw consent before flush!
      mockConsent = 'off';
      telemetry.applyTelemetryConsent();
      await telemetry.closeTelemetry(500);
      await new Promise(resolve => setTimeout(resolve, 50));
    });

    expect(electronFetch).not.toHaveBeenCalled();
  });

  it('delivers distinct failures once and caps repeated reports per fingerprint', async () => {
    const electronFetch = require('electron').net.fetch as jest.Mock;

    await jest.isolateModulesAsync(async () => {
      const telemetry = require('../telemetry');
      telemetry.initTelemetry();

      const cyclic: any = { name: 'CyclicThing' };
      cyclic.self = cyclic;

      const hostile = {
        get message() {
          throw new Error('boom getter');
        }
      };

      const repeated = new Error('same object');
      for (const error of [repeated, repeated, 'second', 'third', 'fourth']) {
        telemetry.captureException(error, { fingerprint: 'startup' });
      }
      telemetry.captureException(cyclic, { fingerprint: 'cyclic' });
      telemetry.captureException(hostile, { fingerprint: 'getter' });
      await telemetry.closeTelemetry(2000);
    });

    const batches = await Promise.all(
      electronFetch.mock.calls.map(
        async ([, options]) => JSON.parse(await decodeBody(options)).batch
      )
    );
    const errors = batches.flat().filter(event => event.event === '$exception');
    const messages = (fingerprint: string) =>
      errors
        .filter(
          event => event.properties.$exception_fingerprint === fingerprint
        )
        .map(event => event.properties.$exception_list[0].value);
    expect(messages('startup').sort()).toEqual([
      'same object',
      'second',
      'third'
    ]);
    expect(messages('cyclic')).toHaveLength(1);
    expect(messages('getter')).toHaveLength(1);
    expect(JSON.stringify(errors)).not.toContain('boom getter');
  });
});
