export const DONATE_URL = 'https://sciget.org/sponsor/';
export const SURVEY_URL =
  'https://uniofqueensland.au1.qualtrics.com/jfe/form/SV_1MvJiHaCQZ4I0Tk';

// Voluntary user research survey window: Oct 1, 2026 – Mar 15, 2027 (inclusive).
export const SURVEY_START = new Date('2026-10-01T00:00:00.000Z');
export const SURVEY_END = new Date('2027-03-15T23:59:59.999Z');

export function isSurveyActive(now: Date = new Date()): boolean {
  const time = now.getTime();
  return time >= SURVEY_START.getTime() && time <= SURVEY_END.getTime();
}
