#!/usr/bin/env node
// Entry point. `mcp` is started by Claude Code, `native-host` by Firefox.
import { runMcp } from './mcp.js';
import { runNativeHost } from './native-host.js';
import { ensureNativeManifest, uninstall, firefoxRunning, packagedXpi, nativeRegistration, staleRegistration } from './install.js';
import { listProfiles, IS_WIN } from './paths.js';

const cmd = process.argv[2];

switch (cmd) {
  case 'mcp': runMcp(); break;
  case 'native-host': runNativeHost(); break;
  case 'install': {
    const r = ensureNativeManifest({ force: true });
    console.log(`Native host ${r.changed ? 'installed' : 'already up to date'}: ${r.manifest}`);
    break;
  }
  case 'uninstall': uninstall(); console.log('Native host removed.'); break;
  case 'doctor': {
    const r = ensureNativeManifest();
    console.log(`host:       ${r.changed ? 'updated' : 'up to date'} (${r.wrapper})`);
    const profiles = listProfiles();
    console.log(`node:       ${process.version}`);
    console.log(`manifest:   ${r.manifest}`);
    if (IS_WIN) {
      console.log(`registry:   ${nativeRegistration() ?? 'missing'}`);
      const stale = staleRegistration();
      if (stale) console.log(`warning:    stale 32-bit registry entry (${stale}). Remove it: reg delete "HKCU\\Software\\WOW6432Node\\Mozilla\\NativeMessagingHosts\\claude_in_firefox" /f`);
    }
    console.log(`firefox:    ${firefoxRunning() ? 'running' : 'not running'}`);
    const xpi = packagedXpi();
    console.log(`package:    ${xpi ? `${xpi.version} (${xpi.file})` : 'missing: no signed extension in dist/ (npm run sign)'}`);
    console.log(`extension:  ${profiles.length ? profiles.map((p) => `${p.label} (${p.profileId})`).join(', ') : 'not connected'}`);
    break;
  }
  default:
    console.error('usage: cif <mcp|native-host|install|uninstall|doctor>');
    process.exit(2);
}
