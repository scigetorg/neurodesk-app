import { readFileSync } from 'fs';
import * as path from 'path';
import * as vm from 'vm';
import {
  DONATE_URL,
  isSurveyActive,
  SURVEY_URL
} from '../welcomeview/supportBanner';

interface IFakeElement {
  hidden: boolean;
  attributes: Record<string, string>;
  listeners: Record<string, Array<() => void>>;
  scrolled: boolean;
  addEventListener: (type: string, fn: () => void) => void;
  setAttribute: (name: string, value: string) => void;
  scrollIntoView: () => void;
  click: () => void;
}

function fakeElement(hidden = false): IFakeElement {
  const el: IFakeElement = {
    hidden,
    attributes: {},
    listeners: {},
    scrolled: false,
    addEventListener(type, fn) {
      if (!this.listeners[type]) {
        this.listeners[type] = [];
      }
      this.listeners[type].push(fn);
    },
    setAttribute(name, value) {
      this.attributes[name] = value;
    },
    scrollIntoView() {
      this.scrolled = true;
    },
    click() {
      for (const fn of this.listeners.click || []) {
        fn();
      }
    }
  };
  return el;
}

function mountSupportBanner(config: {
  donateUrl?: string;
  surveyUrl?: string;
  surveyActive: boolean;
  dismissed: boolean;
}) {
  const source = readFileSync(
    path.join(__dirname, '../welcomeview/welcomeview.ts'),
    'utf8'
  );
  const start = source.indexOf('function initSupportBanner()');
  const end = source.indexOf(
    "document.addEventListener('DOMContentLoaded', initSupportBanner);",
    start
  );
  if (start === -1 || end === -1) {
    throw new Error('Could not locate initSupportBanner in welcomeview.ts');
  }

  const elements: Record<string, IFakeElement> = {
    'support-banner': fakeElement(config.dismissed),
    'support-footer': fakeElement(!config.dismissed),
    'support-donate-btn': fakeElement(false),
    'support-feedback-btn': fakeElement(!config.surveyActive),
    'support-banner-close': fakeElement(false),
    'support-feedback-details': fakeElement(true),
    'support-survey-btn': fakeElement(false),
    'support-footer-donate': fakeElement(false),
    'support-footer-sep': fakeElement(!config.surveyActive),
    'support-footer-feedback': fakeElement(!config.surveyActive)
  };

  const openedLinks: string[] = [];
  const dismissedCalls: boolean[] = [];

  vm.runInNewContext(`${source.slice(start, end)}; initSupportBanner();`, {
    supportBannerConfig: {
      donateUrl: config.donateUrl ?? DONATE_URL,
      surveyUrl: config.surveyUrl ?? SURVEY_URL,
      surveyActive: config.surveyActive,
      dismissed: config.dismissed
    },
    document: {
      getElementById: (id: string) => elements[id]
    },
    window: {
      electronAPI: {
        openNewsLink: (url: string) => openedLinks.push(url),
        setSupportBannerDismissed: (dismissed: boolean) =>
          dismissedCalls.push(dismissed)
      }
    }
  });

  return { elements, openedLinks, dismissedCalls };
}

describe('supportBanner config', () => {
  it('links Donate to the Sciget sponsor/donation page', () => {
    expect(DONATE_URL).toBe('https://sciget.org/sponsor/');
  });

  it('enables the feedback survey only within the study window', () => {
    expect(isSurveyActive(new Date('2026-09-30T23:59:59Z'))).toBe(false);
    expect(isSurveyActive(new Date('2026-10-01T00:00:00Z'))).toBe(true);
    expect(isSurveyActive(new Date('2026-12-26T00:00:00Z'))).toBe(true);
    expect(isSurveyActive(new Date('2027-03-15T23:59:59Z'))).toBe(true);
    expect(isSurveyActive(new Date('2027-03-16T00:00:00Z'))).toBe(false);
  });
});

describe('WelcomeView support banner interactions', () => {
  it('opens the Sciget donation page and toggles feedback details on demand', () => {
    const { elements, openedLinks, dismissedCalls } = mountSupportBanner({
      surveyActive: true,
      dismissed: false
    });

    expect(elements['support-banner'].hidden).toBe(false);
    expect(elements['support-footer'].hidden).toBe(true);
    expect(elements['support-feedback-details'].hidden).toBe(true);

    elements['support-donate-btn'].click();
    expect(openedLinks).toEqual([DONATE_URL]);

    elements['support-feedback-btn'].click();
    expect(elements['support-feedback-details'].hidden).toBe(false);
    expect(elements['support-feedback-btn'].attributes['aria-expanded']).toBe(
      'true'
    );

    elements['support-survey-btn'].click();
    expect(openedLinks).toEqual([DONATE_URL, SURVEY_URL]);

    elements['support-feedback-btn'].click();
    expect(elements['support-feedback-details'].hidden).toBe(true);
    expect(elements['support-feedback-btn'].attributes['aria-expanded']).toBe(
      'false'
    );
    expect(dismissedCalls).toEqual([]);
  });

  it('persists dismissal and shows the quiet footer instead', () => {
    const { elements, openedLinks, dismissedCalls } = mountSupportBanner({
      surveyActive: true,
      dismissed: false
    });

    elements['support-feedback-btn'].click();
    elements['support-banner-close'].click();

    expect(elements['support-banner'].hidden).toBe(true);
    expect(elements['support-footer'].hidden).toBe(false);
    expect(elements['support-feedback-details'].hidden).toBe(true);
    expect(dismissedCalls).toEqual([true]);

    elements['support-footer-donate'].click();
    expect(openedLinks).toEqual([DONATE_URL]);

    elements['support-footer-feedback'].click();
    expect(elements['support-banner'].hidden).toBe(false);
    expect(elements['support-feedback-details'].hidden).toBe(false);
    expect(elements['support-banner'].scrolled).toBe(true);
  });

  it('keeps the banner hidden on load when already dismissed', () => {
    const { elements } = mountSupportBanner({
      surveyActive: true,
      dismissed: true
    });

    expect(elements['support-banner'].hidden).toBe(true);
    expect(elements['support-footer'].hidden).toBe(false);
  });

  it('hides feedback controls outside the survey window while keeping Donate', () => {
    const { elements, openedLinks } = mountSupportBanner({
      surveyActive: false,
      dismissed: false
    });

    expect(elements['support-banner'].hidden).toBe(false);
    expect(elements['support-donate-btn'].hidden).toBe(false);
    expect(elements['support-feedback-btn'].hidden).toBe(true);
    expect(elements['support-footer-sep'].hidden).toBe(true);
    expect(elements['support-footer-feedback'].hidden).toBe(true);

    elements['support-donate-btn'].click();
    expect(openedLinks).toEqual([DONATE_URL]);
  });
});
