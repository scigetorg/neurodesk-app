import yargs from 'yargs/yargs';

export function parseArgs(argv: string[]) {
  return (
    yargs(argv)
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
      // Or the file name 1.0 would become 1.
      .parserConfiguration({ 'parse-positional-numbers': false })
      .help('h')
      .alias({
        h: 'help'
      })
      .parseSync()
  );
}
