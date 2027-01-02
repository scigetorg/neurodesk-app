import { createRenderer } from '../../__mocks__/renderer';
import { ProgressView } from '../progressview/progressview';
import { EventTypeMain } from '../eventtypes';

const { render, bridge, ipc } = createRenderer(() =>
  require('../progressview/preload')
);

function showProgress() {
  return render(
    () => new ProgressView({ isDarkTheme: false }),
    document => {
      Object.assign(document.querySelector('#progress-logo svg')!, {
        pauseAnimations: jest.fn(),
        unpauseAnimations: jest.fn()
      });
    }
  );
}

it('displays launch output and titles as text through the progress preload', async () => {
  const { document, view } = showProgress();
  view.setChildProcessLog('404 GET /a <b>file</b>.ipynb\n');
  view.setProgress('Failed <b>now</b>', '', false);
  await Promise.resolve();

  const log = document.getElementById('child-process-log')!;
  expect(log.textContent).toBe('404 GET /a <b>file</b>.ipynb\n');
  expect(document.getElementById('progress-title')!.textContent).toBe(
    'Failed <b>now</b>'
  );
  expect(
    document.querySelector('#child-process-log b, #progress-title b')
  ).toBeNull();
});

it('updates download progress without losing the Cancel link under the pointer', async () => {
  const { document, view } = showProgress();
  const update = async (percent: number) => {
    view.setProgress(
      `Downloading ${percent}%`,
      `<div>${percent} MB received</div><div><a>Cancel</a></div>`,
      true
    );
    await Promise.resolve();
  };
  await update(10);
  const link = document.querySelector('#progress-detail a');
  expect(link!.textContent).toBe('Cancel');
  await update(75);
  expect(document.querySelector('#progress-detail a')).toBe(link);
  expect(document.getElementById('progress-detail')!.textContent).toContain(
    '75 MB received'
  );
  expect(document.getElementById('progress-bar')!.style.width).toBe('75%');
  view.setProgress('Starting container', '', false);
  await Promise.resolve();
  expect(document.getElementById('progress-bar-container')!.style.display).toBe(
    'none'
  );
  expect(document.querySelector('#progress-detail a')).toBeNull();
});

it('limits the progress page to four parameterless actions', () => {
  for (const channel of [...Object.values(EventTypeMain), 'unknown']) {
    bridge.electronAPI.sendMessageToMain(channel, 'unexpected payload');
  }
  expect(ipc.send.mock.calls.map(([event]) => event).sort()).toEqual(
    [
      EventTypeMain.CancelSessionLaunch,
      EventTypeMain.NativeReopenDesktop,
      EventTypeMain.ShowLogs,
      EventTypeMain.ShowWelcomeView
    ].sort()
  );
  expect(ipc.send.mock.calls.every(args => args.length === 1)).toBe(true);
});
