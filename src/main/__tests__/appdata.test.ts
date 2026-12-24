import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { app } from 'electron';
import { appData } from '../config/appdata';

describe('ApplicationData', () => {
  it('drops legacy recent sessions while retaining remote browser data for Clear History', () => {
    const dataDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'neurodesk-appdata-')
    );
    const appDataPath = path.join(dataDir, 'app-data.json');
    const getPath = jest.spyOn(app, 'getPath').mockImplementation(name => {
      return name === 'userData' ? dataDir : os.homedir();
    });

    try {
      fs.writeFileSync(
        appDataPath,
        JSON.stringify({
          sessions: [
            {
              remoteURL: 'https://current.example.org',
              partition: 'persist:current'
            }
          ],
          recentSessions: [
            {
              remoteURL: 'https://old.example.org',
              partition: 'persist:legacy'
            },
            { workingDirectory: '/old/workspace' },
            { partition: 'partition:temporary' }
          ],
          persistentRemotePartitions: ['persist:legacy'],
          recentRemoteURLs: [
            {
              url: 'https://user:pass@remote.example.org/lab?token=secret',
              date: '2026-01-01T00:00:00Z'
            },
            { url: 'file:///etc/passwd', date: '2026-01-01T00:00:00Z' }
          ]
        })
      );

      appData.read();
      expect(appData.persistentRemotePartitions).toEqual([
        'persist:legacy',
        'persist:current'
      ]);

      appData.save();
      const saved = JSON.parse(fs.readFileSync(appDataPath, 'utf8'));
      expect(saved).not.toHaveProperty('recentSessions');
      expect(saved.persistentRemotePartitions).toEqual([
        'persist:legacy',
        'persist:current'
      ]);
      expect(saved.recentRemoteURLs).toEqual([
        {
          url: 'https://remote.example.org/lab',
          date: '2026-01-01T00:00:00.000Z'
        }
      ]);
      expect(saved.sessions).toHaveLength(1);
    } finally {
      getPath.mockRestore();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('strips tokens and credentials from recent remote URLs and rejects non-http schemes', () => {
    appData.recentRemoteURLs = [];
    appData.addRemoteURLToRecents(
      'https://user:pass@hub.example.org/lab?token=secret123&workspace=foo'
    );
    appData.addRemoteURLToRecents('file:///etc/passwd');
    appData.addRemoteURLToRecents('javascript:alert(1)');

    expect(appData.recentRemoteURLs).toHaveLength(1);
    expect(appData.recentRemoteURLs[0].url).toBe(
      'https://hub.example.org/lab?workspace=foo'
    );
  });
});
