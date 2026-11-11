# claude-in-firefox

Claude in Chrome, for Firefox. A Claude Code plugin made of a Firefox extension, a native messaging host and
an MCP server. Claude Code gets the same browser tools as Claude in Chrome (`mcp__plugin_firefox-browser_firefox__*`:
same tool names, inputs and result texts, matching Claude in Chrome 1.0.106) and uses them in your everyday, logged-in Firefox profile. No debugging mode
and no separate profile are needed.

## Install

You need Firefox 156 or later (the regular installer from mozilla.org, not the Microsoft Store version), Node 20 or
later, and one of:

- macOS: verified.
- Windows 10 or later: beta. The unit tests and the end-to-end run pass in CI (`.github/workflows/windows.yml`,
  real Firefox on windows-latest), but nobody has used it on a real machine yet. A dialog that a page opens
  while it loads can still hold the page on a slow machine
  ([#6](https://github.com/RaggioS/claude-in-firefox/issues/6)); `navigate` then reports it after a few seconds
  and asks you to close the dialog.
- Linux: best effort, not tested.

```
/plugin marketplace add RaggioS/claude-in-firefox
/plugin install firefox-browser@firefox-browser
```

Then ask Claude Code to do something in the browser. On the first call the plugin:

1. registers its native messaging host with Firefox;
2. starts Firefox if it is closed;
3. opens the signed extension in Firefox, which shows an install prompt. Click **Add**.

That is all. Run `node <plugin dir>/host/cif.js doctor` to check the setup.

### Windows

The first call registers the native messaging host for your user: the key
`HKCU\Software\Mozilla\NativeMessagingHosts\claude_in_firefox` points to a manifest in
`%USERPROFILE%\.claude-in-firefox`, next to a small `native-host.bat` that starts Node. Nothing needs administrator
rights. `cif doctor` shows whether the key points to this install.

- Uninstall: `node <plugin dir>\host\cif.js uninstall` deletes the registry key (when it points to this install), the manifest and the `.bat`. Then
  remove the plugin and the extension (about:addons).
- `doctor` says the registry entry is missing or points to another install: run `node <plugin dir>\host\cif.js install`.
- Firefox cannot start the host although the registry is right: the `.bat` is blocked. The policy "Prevent access to
  the command prompt" with "Disable the command prompt script processing also" set to Yes (`DisableCMD` = 1), or an
  AppLocker or WDAC script rule, stops batch files. Ask your administrator to allow
  `%USERPROFILE%\.claude-in-firefox\native-host.bat`, or to set `DisableCMD` to 2.
- Firefox starts the `.bat` with `cmd.exe /s/c`, without `/d`, so a command in the `AutoRun` value of
  `HKCU\Software\Microsoft\Command Processor` (or the same key in HKLM) runs first. If it prints anything, the
  native messaging channel breaks and the extension never connects. Remove the output or the `AutoRun` command;
  the plugin cannot prevent it.
- `CIF_DIR` must be inside your user profile folder: Windows has no owner-only mode, and the profile's
  permissions are what keep other users away from the secret in it.
- Firefox is not found: the plugin looks in App Paths and in the usual install folders. Install Firefox from
  mozilla.org; the Microsoft Store (MSIX) version is not supported.

## How it works

```
Claude Code ──stdio──▶ MCP server (one per session)
                         │ unix socket in ~/.claude-in-firefox (0700);
                         │ a named pipe on Windows
                         ▼
                    native host (started by Firefox)
                         │ native messaging
                         ▼
                    Firefox extension ──▶ your tabs
```

- Claude works in background tabs of your current Firefox window, in an orange tab group titled **Claude ·
  <project>** after the working folder of the Claude Code session. No
  new window opens and you stay on your own tab. Your own tabs are never touched. Each Claude Code session
  has its own group. Claude opens a window of its own only when no Firefox window is open, or for
  `resize_window`, so that your window keeps its size.
- An orange frame with a **Stop** button marks the tabs Claude works in. An orange cursor shows each click
  and each piece of typing. The toolbar button shows the active sessions and a timeline of recent actions,
  and has **Pause** and **Stop** buttons.
- Pause and Stop hold every session, including ones that start later, and Firefox restarts too. Stop also
  ends the sessions. Only **Resume** in the toolbar button lets Claude use Firefox again.
- A session ends when Claude Code exits or when you press Stop (a session without tabs also ends after 15
  minutes without activity). When Claude Code exits, Claude's tabs you never opened are closed. Tabs you
  opened, and tabs waiting for you (login, CAPTCHA, payment), are ungrouped and returned to you, with
  Claude's frame, cursor and page hooks removed. After Stop, all tabs stay open. Tabs you open yourself
  from a Claude tab (for example with a middle click) are yours, not Claude's. Nothing runs in your tabs
  outside a session.

## Privacy and safety

- Deny-list: by default, password managers, Google, Microsoft and Apple account pages, PayPal, major
  Italian banks, crypto exchanges and wallets, and brokers and trading platforms. You can edit it in the
  extension options; entries added by a later version are added once to an existing list. Claude cannot open, read, capture or record these
  sites, including when they are embedded in another page.
- Pages that need you are flagged: login forms, CAPTCHAs and payment forms. Claude is told to ask you, the
  window flashes and a notification is shown: click it to open Claude's tab. These pages are never recorded.
- The audit log keeps the tool, the action and Claude's own summary. It never stores typed text.
- In network logs, header values outside a short allow-list are redacted, as are secret-looking query
  values. Tab lists and navigation results show URLs without userinfo and with the values of secret-looking
  query or fragment parameters (token, code, key, password, session, ...) replaced by `REDACTED`.
- `file_upload` only reads files from the session's working folder, Claude's private temporary folder, the
  screenshots saved with `save_to_disk` or folders you list in `CIF_UPLOAD_DIRS`. It never reads hidden or
  credential files, files that contain private keys, or files with several hard links.
- There are no network listeners and no telemetry. On macOS and Linux, any process running as your user can reach
  the socket directory, the same as with Claude in Chrome's native host. On Windows the native host listens on a
  named pipe with a random name that other local processes may be able to open; the host answers only a client that
  proves it knows a random secret, kept in a file in your profile folder, and the client checks the same of the host.

## Additions over Claude in Chrome

- Clicks, typing and key presses wait for the page to settle. They then report what changed (new controls,
  dialogs, navigation), so fewer screenshots are needed.
- Page dialogs never block: they are dismissed, or accepted with `dialog: "accept"`.
- `computer` screenshot and zoom accept `copy_to_clipboard: true`.
- `gif_creator` with `format: "webm"` records a real-time video. Exports go to Downloads.
- `list_downloads` lists the files your session's tabs downloaded.
- `read_page` accepts `grep` and `ignore_selectors`. `read_network_requests` accepts `include_headers`.
- `tabs_create_mcp` accepts an optional `url`.

`docs/chrome-parity.md` lists every result format.

## Development

```
npm install          # web-ext only
npm test             # unit tests (also run on Windows in CI)
npm run e2e          # temporary Firefox profile + fixture server, every tool end to end (Windows: Actions > Windows > Run workflow)
npm run lint:ext
AMO_JWT_ISSUER=... AMO_JWT_SECRET=... npm run sign   # signed XPI in dist/ (unlisted AMO channel)
```

Releasing a new version: bump the version in `package.json`, `extension/manifest.json` and
`.claude-plugin/plugin.json` (a unit test keeps them equal). Then sign it on the unlisted AMO channel, either
with `npm run sign` or by uploading `npm run build`'s zip in the AMO Developer Hub ("On your own", with the
source and build notes). Put the signed file in `dist/` as `claude_for_firefox-<version>.xpi`. The plugin
offers it to Firefox when it is newer than the installed extension.
