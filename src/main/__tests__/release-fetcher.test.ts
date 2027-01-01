import { app } from 'electron';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { reply, request } from '../../__mocks__/https';
import { clearMemoryCache, fetchReleases } from '../releases/releaseFetcher';

jest.mock('https', () => require('../../__mocks__/https'));

const DAY = 24 * 60 * 60 * 1000;
const history = 'https://catalog.test/releases.mdx';
const fallback = '2026-01-01';
const fetchVersions = () => fetchReleases(history, fallback);

describe('release history', () => {
  let directory: string;
  let now: number;

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'releases-'));
    jest.spyOn(app, 'getPath').mockReturnValue(directory);
    now = Date.UTC(2026, 10, 5);
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    request.mockReset();
  });

  afterEach(() => {
    clearMemoryCache();
    jest.restoreAllMocks();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  it('offers only unique calendar dates from level-three MDX headings, newest first', async () => {
    reply({
      body: `---
title: Release History
---
**Latest Version:** 2026-12-31
## 2026-10-31
### 2024-02-29
### 2026-02-29
### 2026-13-45
<details>
<summary>
### 2026-09-23 <Badge text="Latest" />
</summary>
#### 2026-08-11
</details>
### 2026-07-11
### 2026-09-23
`
    });
    await expect(fetchVersions()).resolves.toEqual([
      '2026-09-23',
      '2026-07-11',
      '2024-02-29'
    ]);
  });

  it('keeps independent histories on disk across restarts, then serves them from memory', async () => {
    const other = 'https://catalog.test/other.mdx';
    reply({ body: '### 2026-09-23' });
    reply({ body: '### 2026-10-01' });
    await fetchVersions();
    await fetchReleases(other, fallback);
    clearMemoryCache();
    now += DAY - 1;
    await expect(fetchVersions()).resolves.toEqual(['2026-09-23']);
    await expect(fetchReleases(other, fallback)).resolves.toEqual([
      '2026-10-01'
    ]);

    // A disk lookup cannot satisfy the next call.
    fs.rmSync(directory, { recursive: true });
    await expect(fetchVersions()).resolves.toEqual(['2026-09-23']);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('revalidates at 24 hours and only falls back to stale releases until the next successful fetch', async () => {
    reply({ body: '### 2026-07-11' });
    await fetchVersions();
    now += DAY;

    reply({ error: new Error('offline') });
    await expect(fetchVersions()).resolves.toEqual(['2026-07-11']);
    expect(request).toHaveBeenCalledTimes(2);
    reply({ body: '### 2026-09-23' });
    await expect(fetchVersions()).resolves.toEqual(['2026-09-23']);
    expect(request).toHaveBeenCalledTimes(3);

    clearMemoryCache();
    await expect(fetchVersions()).resolves.toEqual(['2026-09-23']);
    expect(request).toHaveBeenCalledTimes(3);
  });

  it.each(['not valid JSON', '{"versions":[],"fetchedAt":"yesterday"}'])(
    'replaces a damaged cache (%s) with fresh results that survive a restart',
    async contents => {
      reply({ body: '### 2026-06-04' });
      await fetchVersions();
      clearMemoryCache();
      const cache = path.join(directory, 'release-cache');
      const [file] = fs.readdirSync(cache);
      fs.writeFileSync(path.join(cache, file), contents);
      reply({ body: '### 2026-07-11' });
      await expect(fetchVersions()).resolves.toEqual(['2026-07-11']);
      clearMemoryCache();
      await expect(fetchVersions()).resolves.toEqual(['2026-07-11']);
      expect(request).toHaveBeenCalledTimes(2);
    }
  );

  it('recovers from a malformed redirect and an empty feed without caching either fallback', async () => {
    reply({ status: 302, location: 'https://[invalid-host' });
    await expect(fetchVersions()).resolves.toEqual([fallback]);
    expect(request).toHaveBeenCalledTimes(1);
    reply({ body: '# Release history\nNo entries yet.' });
    await expect(fetchReleases(history, '')).resolves.toEqual([]);
    reply({ body: '### 2026-07-11' });
    await expect(fetchVersions()).resolves.toEqual(['2026-07-11']);
  });

  it('keeps usable results in memory if the cache directory cannot be created', async () => {
    fs.writeFileSync(path.join(directory, 'release-cache'), 'existing file');
    reply({ body: '### 2026-08-08' });
    await expect(fetchVersions()).resolves.toEqual(['2026-08-08']);
    await expect(fetchVersions()).resolves.toEqual(['2026-08-08']);
    expect(request).toHaveBeenCalledTimes(1);
  });
});
