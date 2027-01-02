import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { inspect } from 'util';

jest.mock('posthog-node', () => ({ PostHog: jest.fn() }));
jest.mock('../../package.json', () => ({ version: 'test' }), { virtual: true });

const host = 'https://posthog.example';

function setup() {
  const root = fs.realpathSync.native(
    fs.mkdtempSync(path.join(os.tmpdir(), 'telemetry-'))
  );
  const home = path.join(root, 'private-home');
  fs.mkdirSync(home);
  const config = path.join(root, 'telemetry-config.json');
  const { app, net } = require('electron');
  jest
    .spyOn(app, 'getPath')
    .mockImplementation(name => (name === 'home' ? home : root));
  jest.spyOn(app, 'getVersion').mockReturnValue('2.0.0');
  jest
    .spyOn(require('../appPaths'), 'getTelemetryConfigPath')
    .mockReturnValue(config);

  const { PostHog } = require('posthog-node');
  const client = Object.assign(new EventEmitter(), {
    capture: jest.fn(),
    captureException: jest.fn(),
    disable: jest.fn().mockResolvedValue(undefined),
    shutdown: jest.fn().mockResolvedValue(undefined)
  });
  PostHog.mockImplementation(() => client);
  const log = require('electron-log').default;
  // inspect includes Error.message and cause, which JSON.stringify can hide.
  const diagnostics = () =>
    inspect(
      [log.info, log.warn, log.error, log.debug].flatMap(
        level => level.mock.calls
      ),
      { depth: null }
    );

  const { userSettings, SettingType } = require('../config/settings');
  const consent = (value: string) =>
    userSettings.setValue(SettingType.telemetryConsent, value);
  consent('on');
  const telemetry = require('../telemetry') as typeof import('../telemetry');
  return {
    root,
    home,
    config,
    client,
    PostHog,
    telemetry,
    consent,
    log,
    diagnostics,
    userSettings,
    SettingType,
    electronFetch: net.fetch as jest.Mock
  };
}

describe('telemetry at the analytics client boundary', () => {
  let fixture: ReturnType<typeof setup>;

  beforeEach(() => {
    // Each app start has its own client, settings and configuration.
    jest.resetModules();
    jest.replaceProperty(process, 'env', {
      ...process.env,
      POSTHOG_API_KEY: 'private-key',
      POSTHOG_HOST: host
    });
    fixture = setup();
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
    fs.rmSync(fixture.root, { recursive: true, force: true });
  });

  it('sends useful crash details without disclosing paths, tokens or environment values', () => {
    const {
      home,
      root,
      userSettings,
      SettingType,
      telemetry,
      PostHog
    } = fixture;
    const storage = path.join(home, 'private-storage');
    const additional = path.join(home, 'private-link');
    const target = path.join(root, 'private-target');
    const work = path.join(home, 'private-work');
    fs.mkdirSync(target);
    fs.symlinkSync(target, additional, 'junction');
    userSettings.setValue(
      SettingType.neurodesktopStorageDirectory,
      `${home}/gone/../private-storage`
    );
    userSettings.setValue(SettingType.serverArgs, additional);
    userSettings.setValue(SettingType.defaultWorkingDirectory, work);
    userSettings.setValue(SettingType.engineType, 'podman');
    userSettings.setValue(SettingType.cvmfsMode, 'true');
    userSettings.setValue(SettingType.serverEnvVars, { STUDY: 'private-env' });
    telemetry.initTelemetry();
    const filter = PostHog.mock.calls[0][1].before_send;
    const report = filter({
      event: '$exception',
      properties: {
        ...telemetry.collectSharedContext(),
        logTail: 'private log content',
        ['$exception_list']: [
          {
            type: 'Error',
            value: `copy ${additional} to ${target}/scan.nii from ${storage} using ${work}/a.ipynb and private-env`
          },
          {
            type: 'Error',
            value: `docker run -e KEY="private value" -e NUMBER=42 --ServerApp.token='private-key' --port 8888`
          }
        ]
      }
    });
    expect(report.properties).toMatchObject({
      engineType: 'podman',
      cvmfsMode: 'true',
      appVersion: '2.0.0',
      platform: process.platform
    });
    expect(report.properties.$exception_list.map(item => item.value)).toEqual([
      'copy ~ to ~/scan.nii from ~ using ~/a.ipynb and <redacted>',
      "docker run -e KEY=<redacted> -e NUMBER=<redacted> --ServerApp.token='<token>' --port 8888"
    ]);
    expect(JSON.stringify(report)).not.toContain('private');
  });

  it('keeps the failure stage without revealing a secret split by the message size limit', () => {
    const { userSettings, SettingType, telemetry, PostHog } = fixture;
    userSettings.setValue(SettingType.serverEnvVars, {
      STUDY: 'private-credential'
    });
    telemetry.initTelemetry();
    // Redacting the long flag makes the following text visible in the
    // exception summary. The input limit falls in the middle of STUDY.
    const value =
      'docker run -e DATA='.padEnd(8184, 'x') + ' private-credential';
    const event = PostHog.mock.calls[0][1].before_send({
      event: '$exception',
      properties: {
        stage: 'container_start',
        ['$exception_list']: [{ type: 'Error', value }]
      }
    });
    expect(event.properties.stage).toBe('container_start');
    expect(event.properties.$exception_list[0].type).toBe('Error');
    expect(JSON.stringify(event)).not.toContain('private');
  });

  it('keeps public registry and local engine details while removing private network locations', () => {
    const { userSettings, SettingType, telemetry } = fixture;
    userSettings.setValue(SettingType.defaultWorkingDirectory, '/');
    const clean = telemetry.sanitizeProperties({
      paths: String.raw`Cannot read C:\Users\Alice\My Study\scan.nii or \\fileserver\lab\secret.dat`,
      remote:
        'GET https://private-hub.uq.edu.au/user/alice/lab?token=xyz123 failed for alice@uq.edu.au from 10.20.30.40',
      registry: 'Pull from https://ghcr.io/neurodesk/neurodesktop?token=abc',
      engine: 'socket /var/run/docker.sock at 127.0.0.1'
    });
    expect(clean).toEqual({
      paths: 'Cannot read <path> or <path>',
      remote: 'GET <url> failed for <email> from <ip>',
      registry: 'Pull from https://ghcr.io/neurodesk/neurodesktop',
      engine: 'socket /var/run/docker.sock at 127.0.0.1'
    });
  });

  it('keeps credentials and payloads out of diagnostics when using packaged configuration', () => {
    const { config, telemetry, PostHog, client, log, diagnostics } = fixture;
    delete process.env.POSTHOG_API_KEY;
    delete process.env.POSTHOG_HOST;
    fs.writeFileSync(
      config,
      JSON.stringify({ apiKey: 'private-packaged-key', host })
    );
    telemetry.initTelemetry();
    expect(PostHog).toHaveBeenCalledWith(
      'private-packaged-key',
      expect.objectContaining({
        host,
        enableExceptionAutocapture: false,
        disableGeoip: true,
        maxQueueSize: 200,
        ['before_send']: expect.any(Function)
      })
    );
    client.emit('capture', {
      event: 'mini_app_selected',
      properties: { token: 'private-value' }
    });
    client.emit('flush', [{ properties: { token: 'private-value' } }]);
    client.emit('error', {
      name: 'PostHogFetchHttpError',
      status: 401,
      message: 'private-message'
    });
    client.emit('error', {
      name: 'PostHogFetchNetworkError',
      error: { cause: { code: 'ENOTFOUND', message: 'private-value' } }
    });
    expect(log.info).toHaveBeenCalledWith('Telemetry event queued', {
      event: 'mini_app_selected'
    });
    expect(log.info).toHaveBeenCalledWith('Telemetry batch delivered', {
      count: 1
    });
    expect(log.warn).toHaveBeenCalledWith(
      'Telemetry delivery failed',
      expect.objectContaining({ status: 401 })
    );
    expect(log.warn).toHaveBeenCalledWith(
      'Telemetry delivery failed',
      expect.objectContaining({ code: 'ENOTFOUND' })
    );
    expect(diagnostics()).not.toContain('private');
  });

  it('uses Electron networking and logs outcomes without request or error contents', async () => {
    const {
      telemetry,
      PostHog,
      electronFetch,
      log,
      diagnostics,
      config
    } = fixture;
    fs.writeFileSync(
      config,
      JSON.stringify({ apiKey: 'packaged', host: 'https://other.example' })
    );
    telemetry.initTelemetry();
    const [key, { fetch: request, host: endpoint }] = PostHog.mock.calls[0];
    expect(key).toBe('private-key');
    expect(endpoint).toBe(host);
    const options = {
      method: 'POST',
      headers: { Authorization: 'private-key', 'Content-Encoding': 'gzip' },
      body: 'private-body'
    };
    const url = `${host}/batch/?token=private-query`;
    const response = new Response(null, { status: 202 });
    electronFetch.mockResolvedValueOnce(response);
    await expect(request(url, options)).resolves.toBe(response);
    expect(electronFetch).toHaveBeenCalledWith(url, options);
    expect(log.info).toHaveBeenCalledWith(
      'Telemetry request completed',
      expect.objectContaining({
        status: 202,
        hostOrigin: host,
        endpoint: 'batch',
        compressed: true
      })
    );

    const cause = Object.assign(new Error('private-cause'), {
      code: 'ENOTFOUND'
    });
    for (const [error, code] of [
      [Object.assign(new TypeError('private-message'), { cause }), 'ENOTFOUND'],
      [
        new Error('net::ERR_CERT_AUTHORITY_INVALID private-message'),
        'ERR_CERT_AUTHORITY_INVALID'
      ]
    ]) {
      electronFetch.mockRejectedValueOnce(error);
      await expect(request(url, options)).rejects.toBe(error);
      expect(log.warn).toHaveBeenCalledWith(
        'Telemetry request failed',
        expect.objectContaining({ code })
      );
    }
    expect(diagnostics()).not.toContain('private');
  });

  it('retires the analytics client and clears session history on opt-out', () => {
    const { telemetry, consent, client, PostHog } = fixture;
    consent('unset');
    telemetry.initTelemetry();
    expect(PostHog).not.toHaveBeenCalled();
    consent('on');
    telemetry.initTelemetry();
    telemetry.initTelemetry();
    expect(PostHog).toHaveBeenCalledTimes(1);
    const capture = () => {
      telemetry.captureMiniAppSelection('neurodesk', 'local');
      telemetry.captureMiniAppSelection('/Users/private', 'remote');
      telemetry.captureRemoteSessionStarted(true);
    };
    capture();
    const distinctId = client.capture.mock.calls[0][0].distinctId;
    expect(distinctId).toEqual(expect.any(String));
    expect(client.capture.mock.calls.map(([event]) => event)).toEqual([
      {
        distinctId,
        event: 'mini_app_selected',
        properties: expect.objectContaining({
          miniAppId: 'neurodesk',
          launchType: 'local',
          appVersion: '2.0.0',
          platform: process.platform
        })
      },
      {
        distinctId,
        event: 'remote_session_started',
        properties: expect.objectContaining({ persistSessionData: true })
      }
    ]);
    expect(telemetry.getBreadcrumbs().length).toBeGreaterThan(0);
    consent('off');
    capture();
    telemetry.captureException(new Error('private details'));
    telemetry.applyTelemetryConsent();
    expect(client.capture).toHaveBeenCalledTimes(2);
    expect(client.captureException).not.toHaveBeenCalled();
    expect(client.disable).toHaveBeenCalledTimes(1);
    expect(client.shutdown).toHaveBeenCalledTimes(1);
    expect(telemetry.getBreadcrumbs()).toEqual([]);
  });

  it('reports launch outcomes and sends only unexpected failures to error tracking', () => {
    const { telemetry, client } = fixture;
    telemetry.initTelemetry();
    telemetry.captureLocalSessionStartup('docker', false, {
      miniAppId: 'neurodesk',
      durationMs: 4200,
      diagnostics: { imagePulled: false }
    });
    telemetry.captureLocalSessionStartup('docker', true, {
      diagnostics: { stage: 'engine_check', exitCode: 1 },
      error: new Error('Cannot connect to the Docker daemon')
    });
    const crash = new Error('unexpected container crash');
    telemetry.captureLocalSessionStartup('docker', true, {
      diagnostics: { stage: 'container_start', exitCode: 125 },
      error: crash
    });
    const distinctId = client.capture.mock.calls[0][0].distinctId;
    const startup = (props: object) => ({
      distinctId,
      event: 'local_session_started',
      properties: expect.objectContaining({
        engineType: 'docker',
        operatingSystem: process.platform,
        ...props
      })
    });
    expect(client.capture.mock.calls.map(([event]) => event)).toEqual([
      startup({
        failedSessionStartup: false,
        miniAppId: 'neurodesk',
        durationMs: 4200,
        imagePulled: false
      }),
      startup({
        failedSessionStartup: true,
        failureStage: 'engine_check',
        failureReason: 'engine_not_running',
        exitCode: 1
      }),
      startup({
        failedSessionStartup: true,
        failureStage: 'container_start',
        failureReason: 'container_start_failed',
        exitCode: 125
      })
    ]);
    expect(client.captureException.mock.calls).toEqual([
      [
        crash,
        distinctId,
        expect.objectContaining({
          sourceEvent: 'local_session_started',
          stage: 'container_start',
          failureReason: 'container_start_failed',
          ['$exception_fingerprint']:
            'local_session:container_start:container_start_failed',
          breadcrumbs: expect.arrayContaining([
            expect.objectContaining({
              stage: 'container_start',
              outcome: 'failed'
            })
          ])
        })
      ]
    ]);
  });

  it('allows shutdown to finish on the timeout when the client cannot flush', async () => {
    const { telemetry, client } = fixture;
    jest.useFakeTimers();
    telemetry.initTelemetry();
    client.shutdown.mockReturnValue(new Promise(() => undefined));
    const exit = jest.fn();
    const closing = telemetry.closeTelemetry(250).then(exit);
    await jest.advanceTimersByTimeAsync(249);
    expect(exit).not.toHaveBeenCalled();
    expect(client.shutdown).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    await closing;
    expect(exit).toHaveBeenCalledTimes(1);
  });
});
