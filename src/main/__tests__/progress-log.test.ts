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

it('shows the output of a launch as text', () => {
  const progress = new ProgressView({ isDarkTheme: false });
  progress.load();
  const [page] = (progress.view.loadViewContent as jest.Mock).mock.calls[0];
  const script = page.split('<script>')[1].split('</script>')[0];

  const log = { innerHTML: '', append: jest.fn() };
  let show: (output: string) => void;
  vm.runInNewContext(script, {
    document: {
      getElementById: (id: string) => (id === 'child-process-log' ? log : {}),
      querySelector: () => ({})
    },
    window: {
      electronAPI: {
        onGetChildProcressLog: (callback: typeof show) => (show = callback),
        onShowProgress: jest.fn()
      }
    }
  });
  show('404 GET /a <b>file</b>.ipynb\n');
  expect(log.append).toHaveBeenCalledWith('404 GET /a <b>file</b>.ipynb\n');
  expect(log.innerHTML).toBe('');
});
