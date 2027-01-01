import * as fs from 'fs';
import * as path from 'path';

const root = path.resolve(__dirname, '../../..');
const { build } = JSON.parse(
  fs.readFileSync(path.join(root, 'package.json'), 'utf8')
);

describe('Windows installation', () => {
  it('installs the notebook association and shortcuts for the current user', () => {
    expect(build.win.target).toContain('nsis');
    expect(build.fileAssociations).toMatchObject({ ext: 'ipynb' });
    expect(build.nsis).toMatchObject({
      oneClick: true,
      perMachine: false,
      shortcutName: 'Sciget App'
    });
  });

  it('forbids recursive removal and writes to legacy shared folders in the packaged hooks', () => {
    // The real Windows suite tests migration and PATH changes with standard
    // users. It cannot rule out destructive commands that fail under their ACLs.
    const hooks = fs.readFileSync(path.join(root, build.nsis.include), 'utf8');
    const commands = hooks
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(line => !line.startsWith(';'));
    expect(
      commands.filter(
        line =>
          /^RMDir\s+\/r\b/i.test(line) ||
          /^(?:WriteReg\w+|RMDir|Delete)\s+.*C:\\(?:ScigetApp|NeurodeskApp|JupyterLab)\b/i.test(
            line
          )
      )
    ).toEqual([]);
  });
});
