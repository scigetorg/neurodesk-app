import { readFileSync } from 'fs';
import * as path from 'path';
import * as vm from 'vm';

// The page's own script, as there is no page in a unit test.
function apply(folder: string) {
  const source = readFileSync(
    path.join(__dirname, '../settingsdialog/settingsdialog.ts'),
    'utf8'
  );
  const start = source.indexOf('function handleApply()');
  const end = source.indexOf('        }\n', start) + 10;
  const sent: Record<string, unknown[]> = {};
  const control = { value: '', checked: false };
  vm.runInNewContext(`${source.slice(start, end)}; handleApply();`, {
    document: { querySelector: () => control, getElementById: () => control },
    autoUpdateCheckCheckbox: control,
    autoInstallCheckbox: control,
    storageDirectoryInput: control,
    workingDirectoryInput: { value: folder },
    window: {
      electronAPI: new Proxy(
        {},
        {
          get: (_target, name: string) => (...args: unknown[]) =>
            (sent[name] = args)
        }
      )
    }
  });
  return sent;
}

it.each(['/data/project', ''])(
  'saves the additional directory "%s" for the next desktop',
  folder => {
    const sent = apply(folder);
    expect(sent.setServerLaunchArgs).toEqual([folder]);
    expect(sent.setDefaultWorkingDirectory).toEqual([folder]);
    expect(sent).toHaveProperty('restartApp');
  }
);
