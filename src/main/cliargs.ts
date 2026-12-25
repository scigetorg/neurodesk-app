import yargs from 'yargs/yargs';

/**
 * Takes out --working-dir with its value. yargs would remove quotes from the
 * folder name, or read a name such as "-" as a file or an option. An option
 * without a value gives "".
 */
function takeWorkingDir(
  argv: string[]
): { workingDir: string | undefined; rest: string[] } {
  let workingDir: string | undefined;
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--') {
      // After it, everything is a file name.
      rest.push(...argv.slice(i));
      break;
    }
    const option = /^--(?:working-dir|workingDir)(?:=([^]*))?$/.exec(argv[i]);
    if (option) {
      // The last one counts.
      workingDir = option[1] ?? argv[++i] ?? '';
    } else {
      rest.push(argv[i]);
    }
  }
  return { workingDir, rest };
}

export function parseArgs(argv: string[]) {
  const { workingDir, rest } = takeWorkingDir(argv);
  const parsed = yargs(rest)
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
    .parserConfiguration({
      // Or the file name 1.0 would become 1.
      'parse-positional-numbers': false
    })
    .help('h')
    .alias({
      h: 'help'
    })
    .parseSync();
  return Object.assign(parsed, { workingDir });
}
