import * as path from 'node:path';
import { env } from 'node:process';
import { parseObsidianVersions } from 'wdio-obsidian-service';

// Appium runs Obsidian on Android. ANDROID_UDID selects an attached device or running
// emulator. Otherwise ANDROID_AVD selects the AVD to start, defaulting to obsidian_test.
// Docs: https://jesse-r-s-hines.github.io/wdio-obsidian-service/wdio-obsidian-service/README#android

const repoRoot = path.resolve(import.meta.dirname, '..', '..');
const cacheDir = path.resolve(repoRoot, '.obsidian-cache');
const vault = path.resolve(repoRoot, 'dev-documents-vault');

// The manifest's minimum is a public Android release as well as a desktop release.
const versionsSpec =
  env['OBSIDIAN_MOBILE_VERSIONS'] ?? env['OBSIDIAN_VERSIONS'] ?? 'earliest latest';
const versions = await parseObsidianVersions(versionsSpec, { cacheDir });

if (env['CI']) {
  console.log('obsidian-cache-key:', JSON.stringify(versions));
}

export const config: WebdriverIO.Config = {
  runner: 'local',
  framework: 'mocha',
  // The headless Android emulator needs no Linux display server.
  displayServerEnabled: false,

  // Resolved relative to this config file's own directory (tests/e2e/), not the cwd
  // it's invoked from.
  specs: [
    './reader.mobile.e2e.ts',
    './fb2.e2e.ts',
    './html.e2e.ts',
    './txt.e2e.ts',
    './cbz.e2e.ts',
  ],

  maxInstances: 1, // Parallel tests don't work under Appium.
  hostname: env['APPIUM_HOST'] ?? 'localhost',
  port: Number(env['APPIUM_PORT'] ?? 4723),

  // installerVersion isn't meaningful for the mobile app — there's only appVersion.
  capabilities: versions.map(([appVersion]) => ({
    browserName: 'obsidian',
    browserVersion: appVersion,
    platformName: 'Android',
    'appium:automationName': 'UiAutomator2',
    ...(env['ANDROID_UDID']
      ? { 'appium:udid': env['ANDROID_UDID'] }
      : { 'appium:avd': env['ANDROID_AVD'] ?? 'obsidian_test' }),
    // wdio-obsidian-service resets Obsidian itself between tests when needed,
    // so a full app reset per test isn't necessary and would slow things down.
    'appium:noReset': true,
    'appium:adbExecTimeout': 60 * 1000,
    'wdio:obsidianOptions': {
      plugins: [repoRoot],
      vault,
    },
  })),

  services: [
    'obsidian',
    ['appium', { args: { allowInsecure: '*:chromedriver_autodownload,*:adb_shell' } }],
  ],
  reporters: ['obsidian'],

  mochaOpts: {
    grep: env['E2E_GREP'],
    ui: 'bdd',
    timeout: 60 * 1000,
  },
  waitforInterval: 250,
  waitforTimeout: 5 * 1000,
  logLevel: 'warn',

  cacheDir,

  injectGlobals: false,
};
