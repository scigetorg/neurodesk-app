import yargs from 'yargs/yargs';

/** yargs removes quotes after "=", but they can belong to the folder name. */
function protectQuotes(arg: string): string {
  return arg.replace(
    /^(--(?:working-dir|workingDir)=)((["'])[^]*\3)$/,
    (_arg, option, folder) => `${option}"${folder}"`
  );
}

export function parseArgs(argv: string[]) {
  // After "--", everything is a file name.
  const end = argv.includes('--') ? argv.indexOf('--') : argv.length;
  return yargs([...argv.slice(0, end).map(protectQuotes), ...argv.slice(end)])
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
      'parse-positional-numbers': false,
      // The last --working-dir counts. A list would become another name.
      'duplicate-arguments-array': false
    })
    .help('h')
    .alias({
      h: 'help'
    })
    .parseSync();
}
