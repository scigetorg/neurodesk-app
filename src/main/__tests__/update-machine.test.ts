import {
  createInitialUpdateState,
  normalizeReleaseNotes,
  reduceOnCheckStart,
  reduceOnDownloadComplete,
  reduceOnDownloadProgress,
  reduceOnDownloadStart,
  reduceOnError,
  reduceOnNoUpdate,
  reduceOnUpdateAvailable
} from '../updates/updateMachine';

describe('updateMachine', () => {
  it('transitions cleanly through check -> available -> download -> downloaded', () => {
    let state = createInitialUpdateState('2.2.3', true);
    expect(state.status).toBe('idle');

    state = reduceOnCheckStart(state, '2026-12-26T00:00:00.000Z');
    expect(state.status).toBe('checking');

    state = reduceOnUpdateAvailable(
      state,
      '2.3.0',
      '2026-12-26T00:00:01.000Z',
      '<p>Fixes &amp; <b>speedups</b></p><ul><li>Faster startup</li></ul>'
    );
    expect(state.status).toBe('available');
    expect(state.availableVersion).toBe('2.3.0');
    expect(state.releaseNotes).toContain('Fixes & speedups');
    expect(state.releaseNotes).toContain('• Faster startup');
    expect(state.releaseNotes).not.toContain('<b>');

    state = reduceOnDownloadStart(state);
    expect(state.status).toBe('downloading');
    expect(state.downloadPercent).toBe(0);

    state = reduceOnDownloadProgress(state, 42.6);
    expect(state.downloadPercent).toBe(43);

    state = reduceOnDownloadComplete(state, '2.3.0');
    expect(state.status).toBe('downloaded');
    expect(state.downloadedVersion).toBe('2.3.0');
    expect(state.downloadPercent).toBe(100);
  });

  it('marks updates as manual when auto-update is unsupported', () => {
    const initial = createInitialUpdateState('2.2.3', false);
    const available = reduceOnUpdateAvailable(
      initial,
      '2.3.0',
      '2026-12-26T00:00:00.000Z'
    );
    expect(available.status).toBe('manual');
    expect(available.availableVersion).toBe('2.3.0');
  });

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

  it('returns to available on download error so the user can retry', () => {
    let state = createInitialUpdateState('2.2.3', true);
    state = reduceOnUpdateAvailable(state, '2.3.0', '2026-12-26T00:00:00.000Z');
    state = reduceOnDownloadStart(state);
    state = reduceOnError(state, 'network reset', '2026-12-26T00:00:05.000Z');
    expect(state.status).toBe('available');
    expect(state.errorMessage).toBe('network reset');
    expect(state.canRetry).toBe(true);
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
