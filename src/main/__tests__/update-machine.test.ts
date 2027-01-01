import {
  createInitialUpdateState,
  normalizeReleaseNotes,
  reduceOnCheckStart,
  reduceOnDownloadComplete,
  reduceOnDownloadProgress,
  reduceOnError,
  reduceOnNoUpdate,
  reduceOnUpdateAvailable
} from '../updates/updateMachine';

describe('updateMachine', () => {
  it('preserves a downloaded update across later checks or transient errors', () => {
    let state = createInitialUpdateState('2.2.3', true);
    state = reduceOnDownloadComplete(state, '2.3.0');

    state = reduceOnCheckStart(state, '2026-12-26T01:00:00.000Z');
    expect(state.status).toBe('downloaded');

    state = reduceOnNoUpdate(state, '2026-12-26T01:00:01.000Z');
    expect(state.status).toBe('downloaded');
    expect(state.downloadedVersion).toBe('2.3.0');

    state = reduceOnError(state, 'install failed', '2026-12-26T01:00:02.000Z');
    expect(state.status).toBe('downloaded');
    expect(state.errorMessage).toBe('install failed');
    expect(state.canRetry).toBe(true);
  });

  it('keeps a finished download through late progress but clears it for a newer release', () => {
    const downloaded = reduceOnDownloadComplete(
      createInitialUpdateState('2.2.3', true),
      '2.3.0'
    );
    const late = reduceOnDownloadProgress(downloaded, 10);
    expect(late).toEqual(downloaded);
    const same = reduceOnUpdateAvailable(
      late,
      '2.3.0',
      '2026-12-26T00:00:00.000Z'
    );
    expect(same).toMatchObject({
      status: 'downloaded',
      downloadedVersion: '2.3.0',
      downloadPercent: 100
    });
    const newer = reduceOnUpdateAvailable(
      same,
      '2.4.0',
      '2026-12-26T01:00:00.000Z'
    );
    expect(newer).toMatchObject({
      status: 'available',
      availableVersion: '2.4.0',
      downloadedVersion: null,
      downloadPercent: null
    });
  });

  it('normalizes array release notes safely to plain text', () => {
    const notes = normalizeReleaseNotes([
      { version: '2.3.0', note: '<script>alert(1)</script><p>Hello</p>' },
      { version: '2.2.4', note: 'Patch &lt;safe&gt;' }
    ]);
    expect(notes).toContain('v2.3.0');
    expect(notes).toContain('Hello');
    expect(notes).toContain('v2.2.4');
    expect(notes).not.toContain('<script>');
  });

  it('strips nested tag attempts and avoids double-unescaping entities', () => {
    const notes = normalizeReleaseNotes(
      '<sc<script>ript>alert(1)</script> &amp;lt;b&amp;gt;literal&amp;lt;/b&amp;gt;'
    );
    expect(notes).not.toContain('<script');
    expect(notes).toContain('&lt;b&gt;literal&lt;/b&gt;');
  });
});
