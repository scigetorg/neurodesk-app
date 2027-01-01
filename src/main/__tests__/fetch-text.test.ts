import { reply, request } from '../../__mocks__/https';
import { fetchText } from '../net/fetchText';

jest.mock('https', () => require('../../__mocks__/https'));

beforeEach(() => request.mockReset());

describe('fetchText', () => {
  const url = 'https://catalog.test/list/latest';

  it('follows a relative redirect and decodes UTF-8 split between network chunks at the byte limit', async () => {
    const text = 'München';
    const bytes = Buffer.from(text);
    reply({ status: 302, location: '../releases' });
    reply({ body: [bytes.subarray(0, 2), bytes.subarray(2)] });
    await expect(
      fetchText(url, { maxBytes: bytes.length, maxRedirects: 1 })
    ).resolves.toBe(text);
    expect(request.mock.calls.map(([address]) => address)).toEqual([
      url,
      'https://catalog.test/releases'
    ]);
  });

  it('refuses a redirect to plain HTTP before contacting the new host', async () => {
    reply({ status: 301, location: 'http://other.test/a' });
    await expect(fetchText(url)).rejects.toThrow('non-https');
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('stops a redirect loop at the configured limit', async () => {
    reply({ status: 302, location: '/again' });
    reply({ status: 302, location: url });
    await expect(fetchText(url, { maxRedirects: 1 })).rejects.toThrow(
      'Too many redirects'
    );
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('rejects an error response even when it contains a plausible body', async () => {
    reply({ status: 404, body: '### 2026-11-30' });
    await expect(fetchText(url)).rejects.toThrow('HTTP 404');
  });

  it('aborts the redirected response when the cumulative byte count exceeds the limit', async () => {
    reply({ status: 307, location: '/large' });
    const req = reply({
      body: [Buffer.from('1234'), Buffer.from('é'), Buffer.from('ignored')]
    });
    await expect(fetchText(url, { maxBytes: 5 })).rejects.toThrow(
      'exceeds 5 bytes'
    );
    expect(req.destroy).toHaveBeenCalledTimes(1);
  });

  it('applies the timeout to the redirected request and closes its socket', async () => {
    reply({ status: 302, location: '/slow' });
    const slow = reply({ timeout: true });
    await expect(fetchText(url, { timeoutMs: 250 })).rejects.toThrow(
      'Timeout fetching https://catalog.test/slow'
    );
    expect(request.mock.calls[1][1].timeout).toBe(250);
    expect(slow.destroy).toHaveBeenCalledTimes(1);
  });
});
