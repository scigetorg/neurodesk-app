import * as fs from 'fs';
import * as path from 'path';

const pkg = JSON.parse(
  fs.readFileSync(path.resolve(__dirname, '../../../package.json'), 'utf8')
);

describe('Sciget upgrade compatibility', () => {
  it('keeps the existing user profile, application ID, and update feed across the rename', () => {
    expect(pkg.name).toBe('neurodeskapp');
    expect(pkg.build.appId).toBe('org.neurodesk.neurodeskapp');
    const [feed] = pkg.build.publish;
    expect(feed).toMatchObject({
      provider: 'github',
      owner: 'scigetorg',
      repo: 'neurodesk-app'
    });
    expect(pkg.repository).toBe(
      `https://github.com/${feed.owner}/${feed.repo}`
    );
  });

  it('uses the Sciget display name without spaces in the packaged executable name', () => {
    expect(pkg.build.productName).toBe('ScigetApp');
    expect(pkg.build.mac.extendInfo.CFBundleDisplayName).toBe('Sciget App');
    expect(pkg.build.linux.desktop.entry.Name).toBe('Sciget App');
  });
});
