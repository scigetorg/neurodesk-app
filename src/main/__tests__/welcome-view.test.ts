import { createRenderer } from '../../__mocks__/renderer';
import { ContainerCatalog } from '../config/containerCatalog';
import {
  bundledContainerDir,
  getContainerCatalog,
  setContainerCatalog
} from '../config/catalogInstance';
import { EventTypeMain } from '../eventtypes';
import { WelcomeView } from '../welcomeview/welcomeview';
import { toInlineScriptJson } from '../welcomeview/miniapps';
import { SURVEY_URL } from '../welcomeview/supportBanner';

const { render, ipc } = createRenderer(() => require('../welcomeview/preload'));
const settle = () => new Promise(resolve => setImmediate(resolve));

function welcome(now = '2026-10-01T00:00:00Z', supportBannerDismissed = false) {
  return render(
    () =>
      new WelcomeView({
        isDarkTheme: false,
        now: new Date(now),
        supportBannerDismissed
      })
  );
}

beforeEach(() => {
  setContainerCatalog(
    new ContainerCatalog({
      url: '',
      bundledDir: bundledContainerDir(),
      appVersion: '2.3.0'
    })
  );
  ipc.invoke.mockResolvedValue([]);
});

afterEach(() => setContainerCatalog(null));

it('shows an empty result for an unmatched search and restores the grid when cleared', async () => {
  const { document, Event } = welcome();
  await settle();
  const search = document.querySelector<HTMLInputElement>('#searchInput')!;
  search.value = 'coming next';
  search.dispatchEvent(new Event('input'));
  expect(document.querySelector('#appsGrid')!.textContent).toContain(
    'No apps found'
  );
  search.value = '';
  search.dispatchEvent(new Event('input'));
  expect(document.querySelector('#neurodesk .app-title')!.textContent).toBe(
    'neurodesk'
  );
});

it('embeds catalog data in a single script without changing the values', () => {
  const data = [
    '</script><script>bad()</script>',
    '<!-- x -->',
    'a & b',
    'a\u2028b\u2029c'
  ];
  const json = toInlineScriptJson(data);
  expect(json).not.toMatch(/[<>&\u2028\u2029]/);
  expect(JSON.parse(json)).toEqual(data);
});

it('opens only local files in drop order through the welcome page preload', () => {
  const { document, Event } = welcome();
  const event = Object.assign(new Event('drop', { cancelable: true }), {
    dataTransfer: {
      files: [
        { path: '/data/a.ipynb' },
        { path: '' },
        { path: '/data/b.ipynb' }
      ]
    }
  });
  document.dispatchEvent(event);
  expect(event.defaultPrevented).toBe(true);
  expect(ipc.send.mock.calls).toEqual([
    [EventTypeMain.OpenDroppedFiles, ['/data/a.ipynb', '/data/b.ipynb']]
  ]);
});

it('keeps the search during a refresh and launches by catalog ID with a distinct telemetry ID', async () => {
  const remoteUrl = ['https://desktop.example/lab'];
  const releaseHistoryUrl = 'https://desktop.example/releases';
  const entry = {
    title: 'Micro Scope',
    description: 'New microscopy tools',
    registry: 'docker.io/vnmd/microscopy',
    defaultVersion: '2026-09-23',
    containerName: 'microscopy',
    volumeMount: 'micro-home',
    defaultStorageMount: 'micro-storage',
    remoteUrl,
    releaseHistoryUrl
  };
  setContainerCatalog(
    new ContainerCatalog({
      url: 'https://catalog.example/domains.json',
      bundledDir: bundledContainerDir(),
      appVersion: '2.3.0',
      fetchText: async () =>
        JSON.stringify({
          schemaVersion: 1,
          domains: {
            imaging: entry,
            other: {
              ...entry,
              title: 'Another',
              description: 'Other tools',
              containerName: 'other'
            }
          }
        })
    })
  );

  const { document, Event } = welcome();
  const search = document.querySelector<HTMLInputElement>('#searchInput')!;
  search.value = 'Microscopy';
  search.dispatchEvent(new Event('input'));
  expect(document.querySelector('#appsGrid')!.textContent).toContain(
    'No apps found'
  );
  await settle();
  expect(
    Array.from(document.querySelectorAll('.app-card'), card => card.id)
  ).toEqual(['imaging']);

  ipc.invoke.mockResolvedValue(['2026-12-19', '2026-09-23']);
  const click = (selector: string) =>
    document.querySelector<HTMLElement>(selector)!.click();
  click('.split-btn-main');
  await settle();
  expect(ipc.invoke).toHaveBeenCalledWith(
    EventTypeMain.FetchReleases,
    releaseHistoryUrl,
    entry.defaultVersion
  );
  click('.remote-btn');
  click('.split-btn-arrow');
  await settle();
  click('.version-dropdown-item:nth-child(2)');
  expect(ipc.send.mock.calls).toEqual([
    [
      EventTypeMain.CreateNewSession,
      'notebook',
      'imaging',
      '2026-12-19',
      'micro-scope'
    ],
    [EventTypeMain.CreateNewRemoteSession, remoteUrl, 'micro-scope'],
    [
      EventTypeMain.CreateNewSession,
      'notebook',
      'imaging',
      '2026-09-23',
      'micro-scope'
    ]
  ]);
});

it('uses the catalog default when checking for a newer version fails', async () => {
  const { document } = welcome();
  await settle();
  ipc.invoke.mockRejectedValueOnce(new Error('offline'));
  document.querySelector<HTMLElement>('#neurodesk .split-btn-main')!.click();
  await settle();
  expect(ipc.send).toHaveBeenCalledWith(
    EventTypeMain.CreateNewSession,
    'notebook',
    'neurodesk',
    getContainerCatalog().getEntry('neurodesk')!.defaultVersion,
    'neurodesk'
  );
});

describe('support banner', () => {
  it.each([
    ['2026-09-30T23:59:59.999Z', true],
    ['2026-10-01T00:00:00.000Z', false],
    ['2027-03-15T23:59:59.999Z', false],
    ['2027-03-16T00:00:00.000Z', true]
  ] as const)('offers feedback only during the study at %s', (now, hidden) => {
    const { document } = welcome(now);
    expect(document.getElementById('support-feedback-btn')!.hidden).toBe(
      hidden
    );
    expect(document.getElementById('support-footer-feedback')!.hidden).toBe(
      hidden
    );
    expect(document.getElementById('support-footer-sep')!.hidden).toBe(hidden);
    expect(document.getElementById('support-donate-btn')!.hidden).toBe(false);
  });

  it('opens the correct links and persists dismissal with the details collapsed', () => {
    const { document } = welcome();
    const get = (name: string) => document.getElementById(`support-${name}`)!;
    const feedback = get('feedback-btn');
    expect(get('banner').hidden).toBe(false);
    expect(get('feedback-details').hidden).toBe(true);
    get('donate-btn').click();
    feedback.click();
    expect(feedback.getAttribute('aria-expanded')).toBe('true');
    expect(get('feedback-details').hidden).toBe(false);
    get('survey-btn').click();
    get('banner-close').click();
    expect(get('banner').hidden).toBe(true);
    expect(get('footer').hidden).toBe(false);
    expect(feedback.getAttribute('aria-expanded')).toBe('false');
    expect(get('feedback-details').hidden).toBe(true);
    expect(ipc.send.mock.calls).toEqual([
      [EventTypeMain.OpenNewsLink, 'https://sciget.org/sponsor/'],
      [EventTypeMain.OpenNewsLink, SURVEY_URL],
      [EventTypeMain.SetSupportBannerDismissed, true]
    ]);
  });

  it('lets a returning user reopen feedback from the footer', () => {
    const { document } = welcome('2026-11-01', true);
    const banner = document.getElementById('support-banner')!;
    banner.scrollIntoView = jest.fn();
    expect(banner.hidden).toBe(true);
    expect(document.getElementById('support-footer')!.hidden).toBe(false);
    document.getElementById('support-footer-donate')!.click();
    expect(ipc.send).toHaveBeenCalledWith(
      EventTypeMain.OpenNewsLink,
      'https://sciget.org/sponsor/'
    );
    document.getElementById('support-footer-feedback')!.click();
    expect(banner.hidden).toBe(false);
    expect(document.getElementById('support-feedback-details')!.hidden).toBe(
      false
    );
    expect(banner.scrollIntoView).toHaveBeenCalled();
  });
});
