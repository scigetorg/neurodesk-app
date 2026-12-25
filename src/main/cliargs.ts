import yargs from 'yargs/yargs';

/**
 * Splits the command line, so that a file name reaches the app exactly as
 * given. yargs gets the options only: it would read some names as options, or
 * some options as names. --working-dir without a value gives "".
 */
function splitArgs(argv: string[]) {
  let workingDir: string | undefined;
  const files: string[] = [];
  const options: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const folder = /^--(?:working-dir|workingDir)(?:=([^]*))?$/.exec(arg);
    if (arg === '--') {
      // After it, everything is a file name.
      files.push(...argv.slice(i + 1));
      break;
    } else if (folder) {
      // The last one counts.
      workingDir = folder[1] ?? argv[++i] ?? '';
    } else if (/^--(?:log-level|logLevel)$/.test(arg)) {
      options.push(arg, ...argv.slice(++i, i + 1));
    } else if (arg.startsWith('-') && arg !== '-') {
      options.push(arg);
    } else {
      files.push(arg);
    }
  }
  return { files, options, workingDir };
}

export function parseArgs(argv: string[]) {
  const { files, options, workingDir } = splitArgs(argv);
  const parsed = yargs(options)
    .usage('scigetapp [options] folder/file paths')
    .example('scigetapp', 'Launch in default working directory')
    .example('scigetapp .', 'Launch in current directory')
    .example(
      'scigetapp /data/nb/test.ipynb',
      'Launch in /data/nb and open test.ipynb'
    )
    .example('scigetapp /data/nb', 'Launch in /data/nb')
    .example(
      'scigetapp --working-dir /data/nb test.ipynb sub/test2.ipynb',
      'Launch in /data/nb and open /data/nb/test.ipynb and /data/nb/sub/test2.ipynb'
    )
    .option('working-dir', {
      describe: 'Working directory',
      type: 'string'
    })
    .option('log-level', {
      describe: 'Log level',
      choices: ['error', 'warn', 'info', 'verbose', 'debug'],
      default: 'info'
    })
    .help('h')
    .alias({
      h: 'help'
    })
    .parseSync();
  return Object.assign(parsed, { _: files, workingDir });
}
