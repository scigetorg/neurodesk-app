import { session } from 'electron';
import { EventEmitter } from 'events';
import {
  getUiAssetUrl,
  registerUiProtocol,
  registerViewHtml,
  resetUiProtocolForTests
} from '../protocol';
import { isSameServerOrigin } from '../utils';

describe('sciget-ui protocol', () => {
  let request: (url: string, method?: string) => Response;

  beforeEach(() => {
    resetUiProtocolForTests();
    const handle = session.defaultSession.protocol.handle as jest.Mock;
    handle.mockClear();
    registerUiProtocol();
    const [scheme, handler] = handle.mock.calls[0];
    expect(scheme).toBe('sciget-ui');
    request = (url, method = 'GET') => handler(new Request(url, { method }));
  });

  it('serves private views without caching and invalidates only the destroyed window', async () => {
    const window = new EventEmitter();
    const first = registerViewHtml(window as any, '<p>First</p>');
    const other = registerViewHtml(new EventEmitter() as any, '<p>Second</p>');
    const response = request(first);
    expect(response.headers.get('Content-Type')).toBe(
      'text/html; charset=utf-8'
    );
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    const policy = response.headers.get('Content-Security-Policy')!.split('; ');
    expect(policy).toEqual(
      expect.arrayContaining([
        "default-src 'self'",
        "connect-src 'self'",
        "object-src 'none'",
        "base-uri 'none'"
      ])
    );
    expect(await response.text()).toBe('<p>First</p>');
    window.emit('destroyed');
    expect(request(first).status).toBe(404);
    expect(await request(other).text()).toBe('<p>Second</p>');
  });

  it('serves an immutable asset with the same metadata, but no payload, for HEAD', async () => {
    const url = getUiAssetUrl('sciget.svg');
    const get = request(url);
    expect(get.status).toBe(200);
    expect(get.headers.get('Content-Type')).toBe('image/svg+xml');
    expect(get.headers.get('Cache-Control')).toContain('immutable');
    expect(await get.text()).toContain('<svg');
    const head = request(url, 'HEAD');
    expect(head.status).toBe(200);
    get.headers.forEach((value, name) => {
      expect(head.headers.get(name)).toBe(value);
    });
    expect(head.body).toBeNull();
  });

  it('limits access to allowlisted assets on the app host', () => {
    const url = getUiAssetUrl('toolkit.min.js');
    expect(request(url).headers.get('Content-Type')).toBe(
      'text/javascript; charset=utf-8'
    );
    expect(request(url.replace('://app/', '://elsewhere/')).status).toBe(404);
    expect(request(url.replace('toolkit.min.js', 'secret.txt')).status).toBe(
      404
    );
    expect(
      request(url.replace('toolkit.min.js', '../../../package.json')).status
    ).toBe(404);
    expect(request(url, 'POST').status).toBe(405);
  });

  it('allows another path on the same server but isolates other ports and opaque origins', () => {
    const server = 'https://example.org/lab';
    const asset = getUiAssetUrl('toolkit.min.js');
    expect(isSameServerOrigin('https://example.org:443/tree/a', server)).toBe(
      true
    );
    expect(isSameServerOrigin('https://example.org:8888/lab', server)).toBe(
      false
    );
    expect(isSameServerOrigin(asset, server)).toBe(false);
    expect(isSameServerOrigin(asset, 'about:blank')).toBe(false);
  });
});
