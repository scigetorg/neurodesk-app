import { EventEmitter } from 'events';
import {
  getUiAssetUrl,
  registerViewHtml,
  resetUiProtocolForTests,
  resolveUiRequest,
  UI_CONTENT_SECURITY_POLICY
} from '../protocol';
import { isSameServerOrigin } from '../utils';

describe('sciget-ui protocol', () => {
  beforeEach(() => {
    resetUiProtocolForTests();
  });

  it('serves registered view HTML with CSP and cleans up when webContents is destroyed', () => {
    const webContents = new EventEmitter() as any;
    const url = registerViewHtml(
      webContents,
      '<html><body>Hello</body></html>'
    );
    expect(url).toMatch(/^sciget-ui:\/\/app\/view\/[0-9a-f]{32}$/);

    const ok = resolveUiRequest({ url, method: 'GET' });
    expect(ok.status).toBe(200);
    expect(ok.headers['Content-Type']).toBe('text/html; charset=utf-8');
    expect(ok.headers['Content-Security-Policy']).toBe(
      UI_CONTENT_SECURITY_POLICY
    );
    expect(ok.body).toBe('<html><body>Hello</body></html>');

    // Destroyed webContents must automatically drop its view HTML.
    webContents.emit('destroyed');
    expect(resolveUiRequest({ url, method: 'GET' }).status).toBe(404);
  });

  it('serves allowlisted immutable static assets and rejects unknown paths or traversal', () => {
    const assetUrl = getUiAssetUrl('toolkit.min.js');
    const ok = resolveUiRequest({ url: assetUrl, method: 'GET' });
    expect(ok.status).toBe(200);
    expect(ok.headers['Content-Type']).toBe('text/javascript; charset=utf-8');
    expect(ok.headers['Cache-Control']).toContain('immutable');
    expect(Buffer.isBuffer(ok.body)).toBe(true);

    expect(
      resolveUiRequest({
        url: 'sciget-ui://app/assets/v1/../../../package.json',
        method: 'GET'
      }).status
    ).toBe(404);
    expect(
      resolveUiRequest({
        url: 'sciget-ui://app/assets/v1/secret.txt',
        method: 'GET'
      }).status
    ).toBe(404);
    expect(
      resolveUiRequest({
        url: 'sciget-ui://evil/assets/v1/toolkit.min.js',
        method: 'GET'
      }).status
    ).toBe(404);
    expect(resolveUiRequest({ url: assetUrl, method: 'POST' }).status).toBe(
      405
    );
  });

  it('never treats sciget-ui:// as same-origin with any Jupyter HTTP/HTTPS server', () => {
    expect(
      isSameServerOrigin(
        'sciget-ui://app/view/0123456789abcdef0123456789abcdef',
        'http://127.0.0.1:8888/lab'
      )
    ).toBe(false);
    expect(
      isSameServerOrigin(
        'sciget-ui://app/view/0123456789abcdef0123456789abcdef',
        'https://example.org/lab'
      )
    ).toBe(false);
  });
});
