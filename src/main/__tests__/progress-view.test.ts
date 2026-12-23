import * as fs from 'fs';
import { clipboard, Menu } from 'electron';
import { escapeHtml, ProgressView } from '../progressview/progressview';

jest.mock('fs', () => ({
  ...jest.requireActual('fs'),
  readFileSync: jest.fn().mockReturnValue(Buffer.from('<svg></svg>'))
}));

describe('escapeHtml', () => {
  it('escapes HTML special characters so raw error output is rendered safely', () => {
    expect(escapeHtml('<script>"a" & \'b\'</script>')).toBe(
      '&lt;script&gt;&quot;a&quot; &amp; &#39;b&#39;&lt;/script&gt;'
    );
  });
});

describe('ProgressView error log copying', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (fs.readFileSync as jest.Mock).mockReturnValue(Buffer.from('<svg></svg>'));
  });

  it('enables text selection on progress title, error detail, and child process log', () => {
    const pv = new ProgressView({ isDarkTheme: false });
    const pageBody: string = (pv as any)._pageBody;

    expect(pageBody).toContain('user-select: text');
    expect(pageBody).toContain('-webkit-user-select: text');
  });

  it('renders child process log as plain text rather than innerHTML and includes a Copy log button', () => {
    const pv = new ProgressView({ isDarkTheme: false });
    const pageBody: string = (pv as any)._pageBody;

    expect(pageBody).not.toContain('childProcessLog.innerHTML');
    expect(pageBody).toContain('copy-log-button');
    expect(pageBody).toContain('copyToClipboard');
  });

  it('registers a context-menu handler that supports copying selected text and selecting all', () => {
    const pv = new ProgressView({ isDarkTheme: false });
    const wc = pv.view.view.webContents as any;
    const contextMenuCall = wc.on.mock.calls.find(
      (call: any[]) => call[0] === 'context-menu'
    );

    expect(contextMenuCall).toBeDefined();

    const handler = contextMenuCall[1];
    handler({}, { selectionText: 'failed to connect to docker', linkURL: '' });

    expect(Menu.buildFromTemplate).toHaveBeenCalledTimes(1);
    const template = (Menu.buildFromTemplate as jest.Mock).mock.calls[0][0];
    const copyItem = template.find(
      (item: any) => item.role === 'copy' || item.label === 'Copy'
    );
    const selectAllItem = template.find(
      (item: any) => item.role === 'selectAll'
    );
    expect(copyItem).toBeDefined();
    expect(selectAllItem).toBeDefined();

    if (copyItem.click) {
      copyItem.click();
      expect(clipboard.writeText).toHaveBeenCalledWith(
        'failed to connect to docker'
      );
    }
  });

  it('supports clearing child process logs between retries', () => {
    const pv = new ProgressView({ isDarkTheme: false });
    expect(typeof (pv as any).clearChildProcessLog).toBe('function');
  });
});
