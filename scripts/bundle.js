const esbuild = require('esbuild');
const path = require('path');

const watchMode = process.argv.includes('--watch');

const preloadEntries = [
  'aboutdialog/preload',
  'authdialog/preload',
  'consentdialog/preload',
  'dialog/preload',
  'labview/preload',
  'progressview/preload',
  'remoteserverselectdialog/preload',
  'settingsdialog/preload',
  'titlebarview/preload',
  'updatedialog/preload',
  'welcomeview/preload'
];

const mainBuildOptions = {
  entryPoints: [path.resolve(__dirname, '../src/main/main.ts')],
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'cjs',
  mainFields: ['main', 'module'],
  // ejs@5's ESM wrapper omits named exports like escapeXML/render; resolve its CJS entry directly.
  alias: {
    ejs: require.resolve('ejs')
  },
  // Keep readable stack traces for telemetry and crash logs.
  minify: false,
  sourcemap: true,
  external: ['electron'],
  outfile: path.resolve(__dirname, '../build/out/main/main.js')
};

const preloadBuildOptions = {
  entryPoints: Object.fromEntries(
    preloadEntries.map(entry => [
      entry,
      path.resolve(__dirname, `../src/main/${entry}.ts`)
    ])
  ),
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'cjs',
  minify: true,
  sourcemap: false,
  external: ['electron'],
  outdir: path.resolve(__dirname, '../build/out/main')
};

const dialogTitlebarOptions = {
  entryPoints: [
    path.resolve(__dirname, '../src/main/dialog/dialogtitlebar.ts')
  ],
  bundle: true,
  platform: 'browser',
  target: 'es2020',
  format: 'esm',
  minify: true,
  sourcemap: false,
  outfile: path.resolve(__dirname, '../build/out/main/dialog/dialogtitlebar.js')
};

async function run() {
  const configs = [
    mainBuildOptions,
    preloadBuildOptions,
    dialogTitlebarOptions
  ];
  if (watchMode) {
    const contexts = await Promise.all(
      configs.map(cfg => esbuild.context(cfg))
    );
    await Promise.all(contexts.map(ctx => ctx.watch()));
    console.log('[bundle] Watching main, preloads, and dialog scripts...');
    return;
  }

  const start = Date.now();
  await Promise.all(configs.map(cfg => esbuild.build(cfg)));
  console.log(
    `[bundle] Built main + ${preloadEntries.length} preloads in ${
      Date.now() - start
    }ms`
  );
}

run().catch(error => {
  console.error(error);
  process.exit(1);
});
