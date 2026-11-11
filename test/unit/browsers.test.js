// How connected browsers are named.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { computerName, profileName, browserName } from '../../host/paths.js';

test('profile name: from the crash events folder Firefox hands to its children', () => {
  const env = (dir) => ({ MOZ_CRASHREPORTER_EVENTS_DIRECTORY: dir });
  assert.equal(profileName(env('/Users/a/Library/Application Support/Firefox/Profiles/o160evle.default-release/crashes/events')), 'default-release');
  assert.equal(profileName(env('/tmp/cif-e2e-x/firefox-profileAbC123/crashes/events')), 'firefox-profileAbC123');
  assert.equal(profileName(env('C:\\Users\\a\\AppData\\Roaming\\Mozilla\\Firefox\\Profiles\\abcd1234.work\\crashes\\events'), path.win32), 'work');
  assert.equal(profileName({}), '');
});

test('browser name: custom name, computer and profile; plain Firefox when nothing is known', () => {
  assert.equal(browserName({ label: 'Firefox', computer: 'Mac Studio', profile: 'default-release' }), 'Mac Studio · default-release');
  assert.equal(browserName({ label: 'Work', computer: 'Mac Studio', profile: 'default-release' }), 'Work · Mac Studio · default-release');
  assert.equal(browserName({ label: 'Firefox', computer: 'Mac Studio' }), 'Mac Studio');
  assert.equal(browserName({ label: 'Work' }), 'Work');
  assert.equal(browserName({ label: 'Firefox' }), 'Firefox');
  assert.equal(browserName({}), 'Firefox');
  assert.ok(computerName().length > 0 && !/\.local$/i.test(computerName()));
});
