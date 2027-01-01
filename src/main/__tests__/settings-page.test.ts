import * as vm from 'vm';
import { createRenderer } from '../../__mocks__/renderer';
import { SettingsDialog } from '../settingsdialog/settingsdialog';
import {
  CtrlWBehavior,
  CvmfsMode,
  EngineType,
  LogLevel,
  StartupMode,
  TelemetryConsent,
  ThemeType
} from '../config/settings';
import { EventTypeMain, EventTypeRenderer } from '../eventtypes';

const { render, deliver, ipc } = createRenderer(() =>
  require('../settingsdialog/preload')
);

function openSettings() {
  const { document, context } = render(
    () =>
      new SettingsDialog({
        isDarkTheme: false,
        engineType: EngineType.Podman,
        startupMode: StartupMode.WelcomePage,
        cvmfsMode: CvmfsMode.Stream,
        theme: ThemeType.System,
        checkForUpdatesAutomatically: true,
        installUpdatesAutomatically: true,
        installUpdatesAutomaticallyEnabled: true,
        defaultWorkingDirectory: '/old-default',
        neurodesktopStorageDirectory: '/old-storage',
        logLevel: LogLevel.Info,
        serverArgs: '/old-additional',
        serverEnvVars: {},
        ctrlWBehavior: CtrlWBehavior.Warn,
        telemetryConsent: TelemetryConsent.On
      }),
    page => {
      // Mirror the values and checked class normally supplied by the UI toolkit.
      page
        .querySelectorAll<HTMLInputElement>(
          'jp-radio, jp-checkbox, jp-text-field'
        )
        .forEach(el => {
          el.value = el.getAttribute('value') ?? '';
          el.checked = el.hasAttribute('checked');
          el.classList.toggle('checked', el.checked);
        });
    }
  );
  const control = (id: string) =>
    document.getElementById(id) as HTMLInputElement;
  const click = (id: string) =>
    vm.runInContext(
      `(function () { ${control(id).getAttribute(
        'onclick'
      )} }).call(document.getElementById('${id}'))`,
      context
    );
  return { control, click };
}

it('applies the selected folders and privacy choice before asking the app to restart', () => {
  const { control, click } = openSettings();
  expect(control('working-directory').value).toBe('/old-additional');
  expect(control('storage-directory').value).toBe('/old-storage');
  click('select-working-directory');
  expect(ipc.send).toHaveBeenCalledWith(EventTypeMain.SelectWorkingDirectory);
  deliver(EventTypeRenderer.WorkingDirectorySelected, '/research/subject 1');
  deliver(EventTypeRenderer.StorageDirectorySelected, '/data/results');
  control('checkbox-telemetry').checked = false;
  click('apply');

  expect(ipc.send).toHaveBeenCalledWith(
    EventTypeMain.SetDefaultWorkingDirectory,
    '/research/subject 1'
  );
  expect(ipc.send).toHaveBeenCalledWith(
    EventTypeMain.SetServerLaunchArgs,
    '/research/subject 1',
    undefined
  );
  expect(ipc.send).toHaveBeenCalledWith(
    EventTypeMain.SetStorageDirectory,
    '/data/results'
  );
  expect(ipc.send).toHaveBeenCalledWith(
    EventTypeMain.SetTelemetryConsent,
    'off'
  );
  expect(ipc.send).toHaveBeenLastCalledWith(EventTypeMain.RestartApp);
});

it('clears both uses of the additional folder without resetting storage', () => {
  const { control, click } = openSettings();
  control('working-directory').value = '';
  click('apply');
  expect(ipc.send).toHaveBeenCalledWith(
    EventTypeMain.SetDefaultWorkingDirectory,
    ''
  );
  expect(ipc.send).toHaveBeenCalledWith(
    EventTypeMain.SetServerLaunchArgs,
    '',
    undefined
  );
  expect(ipc.send).toHaveBeenCalledWith(
    EventTypeMain.SetStorageDirectory,
    '/old-storage'
  );
});
