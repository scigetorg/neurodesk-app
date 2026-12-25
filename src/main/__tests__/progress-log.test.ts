jest.mock('../dialog/themedview', () => ({
  ThemedView: class {
    loadViewContent = jest.fn();
    view = { webContents: { on: jest.fn() } };
  }
}));
jest.mock('fs', () => ({
  ...jest.requireActual('fs'),
  readFileSync: jest.fn(() => '<svg></svg>')
}));

import { ProgressView } from '../progressview/progressview';
import * as vm from 'vm';

it('shows the title and the output of a launch as text', () => {
  const progress = new ProgressView({ isDarkTheme: false });
  progress.load();
  const [page] = (progress.view.loadViewContent as jest.Mock).mock.calls[0];
  const script = page.split('<script>')[1].split('</script>')[0];

  const log = { innerHTML: '', append: jest.fn() };
  const title = { innerHTML: '', textContent: '' };
  let show: (output: string) => void;
  let showProgress: (title: string) => void;
  vm.runInNewContext(script, {
    document: {
      createElement: () => ({ children: [] as unknown[] }),
      getElementById: (id: string) =>
        id === 'child-process-log'
          ? log
          : id === 'progress-title'
          ? title
          : { children: [], style: {} },
      querySelector: () => ({ pauseAnimations: jest.fn() })
    },
    window: {
      electronAPI: {
        onGetChildProcressLog: (callback: typeof show) => (show = callback),
        onShowProgress: (callback: typeof showProgress) =>
          (showProgress = callback)
      }
    }
  });
  show('404 GET /a <b>file</b>.ipynb\n');
  expect(log.append).toHaveBeenCalledWith('404 GET /a <b>file</b>.ipynb\n');
  expect(log.innerHTML).toBe('');
  showProgress('Failed <b>now</b>');
  expect(title).toEqual({ innerHTML: '', textContent: 'Failed <b>now</b>' });
});
