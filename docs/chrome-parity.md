# Claude in Chrome output parity

Exact result formats of Claude in Chrome, taken from real tool results (Claude Code transcripts, 2026-09/10) and,
since 0.3.0, from the extension itself.
**Target: Claude in Chrome extension 1.0.112, Claude Code 2.1.351, checked 2026-12-17.**
claude-in-firefox must produce the same text so that switching browsers changes nothing for the model.
Tool surface: 22 tools (0.4.0 added `request_user_tab`). `shortcuts_list` and `shortcuts_execute` were removed in 0.3.0, as Claude Code 2.1.319 and
Claude Desktop 4.16336.0 removed them from Chrome's tool surface (2026-11-06).
`|` below separates content blocks of one result.

## Common parts

Tab context block, appended as its own text block after the main result:

```
\n\nTab Context:
- Executed on tabId: 123
- Available tabs:
  • tabId 123: "Title" ("https://example.com/page")
```

- `Executed on tabId` is present when the call targeted a tab; tabs_close_mcp omits it.
- A tab that is still loading shows its hostname as title; a new tab shows `"New Tab" ("")`-like values.
- Screenshot results put the image after the tab context block: `text | tab context | image`.
- Single interactive calls (navigate, computer actions except screenshot/zoom, resize_window, scroll_to, file_upload,
  tabs_context_mcp, tabs_create_mcp) get an extra block nudging towards batching:
  `<system-reminder>You used a single tool call this turn. Prefer browser_batch to execute multiple actions in one call — it is significantly faster. Batch your next sequence of clicks, types, navigations, and screenshots together.</system-reminder>`

## Per tool

| Tool / action | Result text |
|---|---|
| tabs_context_mcp | `{"availableTabs":[{"tabId":1,"title":"New Tab","url":"..."}],"tabGroupId":2}` + tab context (no "Executed on") |
| tabs_create_mcp | `Created new tab. Tab ID: N` + tab context with `Executed on tabId: N`; with `url` (Firefox addition): `Created new tab. Tab ID: N\nNavigated to URL` |
| tabs_create_mcp, group gone | error `This session's tab group no longer exists (tabs were closed). Call tabs_context_mcp with createIfEmpty: true to create a new one.` |
| tabs_close_mcp | `Closed tab N. Group is now empty (auto-removed).` or `Closed tab N. K tab(s) remain.` + tab context |
| tabs_close_mcp, a tab the user shared | `Tab N is the user's own tab, so it stays open. It is no longer shared, and you can no longer use it.` |
| request_user_tab | success: two blocks, `{"sharedTabId":N,"availableTabs":[{"tabId":N,"title":"T","url":"U","shared":true}]}` and `The user shared the tab named by sharedTabId. Don't close it or navigate away from it unless they ask.`; no tab (Not now, timeout after 110 s, session ended, tab no longer shareable): `No tab was shared.`; the user chose a tab on a deny-listed site: `The user chose a tab on a site you can't use.`; another session is already asking: `No tab was shared. Another Claude session is already asking the user for a tab, so a tab they share now goes there. Tell the user, and don't retry.` |
| navigate | `Navigated to URL`; `Navigated back to URL` / `Navigated forward to URL` |
| navigate, page with unsaved changes | error `Navigation was blocked by a "Leave site?" dialog — the page at URL has unsaved changes. The page is still open and its own leave handlers have run. Either address the unsaved state first, or retry with force: true to discard it and navigate anyway.` (Chrome says `still open and unchanged`; Firefox has already run the page's `beforeunload` handlers, so the page may have changed.); with `force: true` the result ends ` (discarded a "Leave site?" dialog — the page had unsaved changes that are now lost)` |
| navigate without tabId | as above, plus block: `\nTab context (from front-loaded tabs_context_mcp):\n{json}\nTabs in this group were opened for this task and are yours to clean up: close each with tabs_close_mcp once you no longer need it and before finishing, unless the user asked to see it or wants it kept open.` (Firefox appends: ` When this Claude Code session ends, Firefox closes the tabs the user never opened: to leave one for the user, tell them to open it.`) |
| computer screenshot | `Successfully captured screenshot (WxH, jpeg) - ID: ss_xxxxxxxxx`; with scale<1: `... - ID: ss_x — 0.5-scale view; coordinate frame: 1440x644.` |
| computer zoom | `Successfully captured zoomed screenshot of region (x0,y0) to (x1,y1) - WxH pixels` |
| left_click | `Clicked at (x, y)` / `Clicked on element ref_N`; a link that opens a new tab appends ` [note: the link opened in a new tab (tab ID N); pass that tab ID to interact with it]` |
| left_click / hover on a ref | rechecked right before the event: `The element with reference "ref_N" is not shown on the page right now. No mouse event was sent. Read the page again before you retry.`; `The page is busy or loading. Try again in a moment.` (no answer within 5 s) |
| double_click / triple_click | `Double-clicked at (x, y)` / `Triple-clicked on element ref_N` |
| right_click | `Right-clicked at (x, y)` (unverified, by analogy) |
| hover | `Hovered at (x, y)` / `Hovered over element ref_N` |
| type | `Typed "text"` |
| key | `Pressed 2 keys: Escape Tab`, `Pressed 1 key: Return`, `Pressed 1 key: Tab (repeated 3 times)` |
| key, invalid | `Error pressing key: no keys were pressed: Unknown key "x". Use a key name (for example Enter, Tab, Escape, ArrowDown or PageDown) or a key combination (for example ctrl+a). To enter text, use the type action.`; `"ctrl+" is incomplete. Join modifiers and one key with "+", for example ctrl+a, or shift++ for the + key.`; `"a+b" has more than one key. ...`; `"shift" on its own doesn't hold for the next key. Join them with "+", for example ctrl+a.`; `Text parameter must be a non-empty string for key action`; `Repeat parameter must be a positive integer` / `cannot exceed 100` |
| key, page zoom (`cmd+=`, `ctrl+-`, `cmd+0`) | error `"cmd+=" was not pressed: page zoom keyboard shortcuts are not supported. To magnify part of the page for closer inspection, use the zoom action with a region instead.` |
| scroll | `Scrolled down by 10 ticks at (x, y)` followed by a screenshot image block |
| scroll_to | `Scrolled to element with reference: ref_N` |
| left_click_drag | `Dragged from (x0, y0) to (x1, y1)` |
| wait | `Waited for 3 seconds`; singular `Waited for 1 second` (verified) |
| unknown ref | error `No element found with reference: "ref_N". The element may have been removed from the page.` |
| read_page | lines `role "name" [ref_N] attr="v"`, one leading space per depth level, then `\n\nViewport: WxH` |
| find | `Found 2 matching elements\n\n- ref_N: role "name" (tag-or-type) - why it matches`; 1 → `Found 1 matching element`; >20 → `Found 20 matching elements (showing first 20, use a more specific query to narrow results)` |
| form_input | `Set text value to "x" (previous: "")` (`textarea`, `email`, ... for other field types), `Set date to "2026-09-26" (previous: 2026-10-01)`, `Selected option "France" in dropdown (previous: "it")`, `Checkbox checked (previous: unchecked)`, `Radio button selected (previous: not selected)`; values of password, hidden and one-time-code fields show as `[redacted]` |
| form_input, box not in the wanted state after the click | error `After the click, the checkbox is unchecked, not checked. The page may have refused the change or may still be updating. Take a screenshot before trying again.`; `Clicked the checkbox, but it was not in the wanted state when the page began to navigate away. Take a screenshot to see the result.`; result `The checkbox is no longer on the page after the click. The page may have redrawn it, so read the page again to see the result.` (also for `radio button`) |
| form_input, no answer | error `Failed to execute form input: the page gave no answer. It may still be loading or navigating, or a dialog it opened may be waiting. ...`; page replaced: `Failed to execute form input: the page closed or navigated before the result came back, so the change may or may not have happened. Take a screenshot to check.` |
| get_page_text | `Title: T\nURL: U\nSource element: <main>\n---\n<innerText>` (source = main content element, else `<body>`; `(the page's main content element had almost no text, so this is all of <body>. ...)` after the source when it fell back). `max_chars` (default 50000): `\n\n[output truncated at N of M characters. Pass a larger max_chars (default 50000) to see more, or use read_page with a ref_id to focus on a smaller section.]`. Less than 10 characters (after the fall back to `<body>`): error `No text content found. Page may contain only images, videos, or canvas-based content.` A `max_chars` that is not a positive number means the default 50000 (Chrome passes it on unchecked, so 0 or a negative number there returns no text). |
| javascript_tool | raw value; strings unquoted, objects as 2-space JSON; empty string → empty text; at most 60000 characters (Chrome 50 KB; Claude Code keeps up to 60000), then `\n[OUTPUT TRUNCATED: Exceeded 60000 character limit]` |
| javascript_tool, password in the page | error `Security check failed: a saved password may have been filled into this tab, so Claude's script did not run. Use a different tab, on a different site, or the person using this browser can finish here.` Chrome refuses when a password the browser filled sits in the page, and also withholds the result afterwards. Firefox has no such signal, so it refuses before running when any password field (type password, or an `autocomplete` of `current-password` or `new-password`) in the page, its open or closed shadow roots or its same-origin frames holds a value, typed or filled, and, as a best effort only, withholds the result (same error) when one holds a value after the script ran (a script can empty the field or send the value away first, so only the check before the run protects). |
| javascript_tool, page replaced | error `Security check failed: the page changed while Claude was using it, so the script may already have run and the result was dropped. Re-read the tab state before retrying.` |
| javascript_tool error | error `JavaScript execution error: TypeError: message\n    at <anonymous>:11:39` |
| read_console_messages | `Found 2 console messages:\n\n[1] [14:40:34] [ERROR] (source:line:col)\nmessage\n\n[2] ...` |
| read_console_messages, none | `No console messages found for this tab.\n\nNote: Console tracking starts when this tool is first called. If the page loaded before calling this tool, you may need to refresh the page to capture console messages from page load.` |
| read_network_requests | `Found 5 network requests (filtered by URL pattern: "x"):\n\n1. url: U\n   method: GET\n   statusCode: 200\n\n2. ...` |
| read_network_requests, none | `No requests matching "x" found for this tab.\n\nNote: Network tracking starts when this tool is first called. If the page loaded before calling this tool, you may need to refresh the page or perform actions that trigger network requests.` |
| resize_window | `Successfully resized window containing tab N to WxH pixels` (no tab context); when the tab shared the user's window it first moves to a window of its own and `. The tab was moved to a window of its own, so the user's window keeps its size` is appended |
| file_upload | `Uploaded 1 file(s) to file input: name.pdf (0 KB total)` |
| browser_batch | each item `[tool] text` or `[computer:action] text`, images interleaved, one tab context at the end; consecutive item texts share one block, one item per line (clients show adjacent blocks run together) |

## Errors

- JSON text where a number, array or object belongs (checked by the MCP server before the extension is asked): `The "navigate" tool did not run: "tabId" came in quotes, as a string of JSON text, and not as a number. Send it as a bare number, for example 123, then make the call again.` (`actions` and `browser_batch` item inputs likewise). Claude Code 2.1.351 uses the opening `... came in quotes, as a string of JSON text, and not as ...`; the closing advice is ours.
- A tool of a shared tab after sharing ended: `Tab N is no longer shared with you. Ask the user to share it again if you still need it.`
- Tab outside the group: `Tab N is not in Claude's tab group for this session. Tools can only target tabs inside the group. Call tabs_context_mcp to list valid tabs (or create the group with createIfEmpty: true), or tabs_create_mcp to add a tab.`
- Internal page: `Can't interact with browser-internal or unparseable URLs. Navigate to a web page first.`
- Group gone (tabs_create_mcp after all session tabs were closed): `This session's tab group no longer exists (tabs were closed). Call tabs_context_mcp with createIfEmpty: true to create a new one.`
- Timeout: `The "<tool>" tool did not respond in time. ... The page may also be loading or unresponsive, or <browser> may be waiting for the user. Try a lighter operation (e.g., "get_page_text" instead of a screenshot) once. ...`

## MCP metadata (Claude Code 2.1.351)

`tools/list` entries carry `_meta["anthropic/maxResultSizeChars"]` on `read_page` and `get_page_text` (500000, the ceiling Claude Code honours) and on `javascript_tool` (100000; the output itself stops at 60000), so that large results are kept inline up to what each tool can return. No `readOnlyHint` annotations: Claude Code would then send reads in parallel, but the extension handles the calls of a session one at a time and each call's time limit starts on arrival, so queued reads could time out.

## Firefox additions (not in Chrome, additive only)

Chrome's own text always comes first; additions are appended so a model used to Chrome reads the same start.

| Where | Addition |
|---|---|
| click, hover, type, key, drag, form_input | after settling (page fetch/XHR, webRequest, navigation, quiet DOM; capped at 3 s): `\n\nThe page navigated to URL`, `\n\nThe page opened a confirm dialog: "msg". It was dismissed (Cancel). To accept it, repeat the action with dialog: "accept" (plus dialog_text for a prompt).`, `\n\nNew on the page:\n<read_page lines, max 15>\n(+N more: use read_page)` |
| any action or navigate | `\n\nNote: this page shows a login form / CAPTCHA / payment form. If it needs the user's own credentials, a CAPTCHA or a payment, ask the user to complete this step in Firefox (the tab is in the orange Claude tab group, and the notification opens it), then continue.` (once per tab, page and kind; the window flashes and a notification is shown, a click on it opens the tab). A page that loads after the action returned, such as a redirect from a timer, is reported in the session's next result as `Tab N loaded a new page meanwhile. Note: ...` |
| click on a native select or file input, scroll at an edge | short note appended to Chrome's text, e.g. `(already at the edge: nothing moved)` |
| computer `dialog`, `dialog_text` | how a dialog opened by this action is answered (default dismiss) |
| computer `copy_to_clipboard` | ` Copied to the clipboard as PNG.` appended |
| read_page `grep`, `ignore_selectors`; read_network_requests `include_headers` | headers are allow-listed, other values `[redacted]`, URL headers without query/fragment |
| read_network_requests "none" note | `Network tracking starts when Claude starts working in the tab.` (deliberate: Firefox logs from session start) |
| gif_creator `format: "webm"` | real-time video of the tab with the visible cursor |
| Tab Context, tabs_context_mcp, navigate, get_page_text, "The page navigated to" | URLs show userinfo and the values of secret-looking query or fragment parameters as `REDACTED` (`https://REDACTED@host/?token=REDACTED&page=2`): token, access_token, id_token, refresh_token, code, key, api_key, apikey, secret, password, passwd, pwd, auth, sig, signature, session, sid, otp and close variants, case-insensitive; other parameters stay as they are (users asked for this in anthropics/claude-code#94361) |
| computer `save_to_disk` | the saved file is a lossless PNG of the same view (the model gets its usual JPEG), written under `~/.claude-in-firefox/screenshots` and named in the result as `Saved to <path>`; Claude in Chrome returned no path and no file (anthropics/claude-code#97428) |
| tab group | titled `Claude · <project>`, the project being the name of the Claude Code session's working folder (`Claude` for the home folder); orange; opened again whenever Claude adds or acts on a tab (anthropics/claude-code#108809) |
| navigate, "Leave site?" probe | Firefox gives extensions no dialog events, so navigate asks the page's own `beforeunload` handlers with a synthetic event before leaving (those handlers run, with their side effects). It asks only for pages the user touched or Claude clicked or typed in, like a real Firefox dialog; `force: true` is best effort (handlers registered earlier on the window in the capture phase still run) |
| tabs_create_mcp `url` | optional: opens that page in the new tab (same rules and result as navigate; the deny-list is checked before the tab is created) (anthropics/claude-code#106848) |
| navigate, page held by a dialog while loading | when Firefox marks the tab as showing a dialog (`attention`) on 3 polls in a row (1.5 s) while the page still loads, and the tab did not carry the mark when the navigation started (the mark stays until the tab is selected, so a tab that still has one from an earlier dialog waits for the load timeout instead). A slow page never counts, however long it takes: `Navigation did not complete: the page stopped responding while loading, most likely because it opened a dialog (alert, confirm, prompt or a login request) that is waiting for the user, ...`; the window flashes and a notification opens the tab (issue #6). Limits: Firefox never marks a tab that is the active tab of its window or alone in its own window, and an HTTP login prompt sets the mark too; for an active or own-window tab a dialog on load waits for the 30 s load timeout (`Navigation did not complete (still loading after 30 s)...`). |
| tabs_context_mcp `createIfEmpty`, tabs_create_mcp | deliberate difference: the tab opens in the background of the user's current window, not in a new window; tabs the user never opened close when Claude Code ends the session |
| JSON documents in session tabs | served as plain text, so Firefox shows the raw JSON like Chrome does (its built-in JSON viewer is a privileged page that no extension can read); the user's own tabs keep the viewer |
| navigate to a `data:` URL | refused with an explanation: Firefox does not let extensions open `data:` URLs in a tab |
| request_user_tab, how the user answers | Chrome shows an in-page pill. Firefox never puts an answer control into a page (a page could imitate or click it): the toolbar popup (opened with `browserAction.openPopup()`, else a notification that opens it) or the toolbar button's right-click menu answers. The menu offers `Let Claude use this tab` and `Stop sharing this tab`; both stay visible (Chrome hides the one that does not apply). A tab offered from the menu with no request open is held for 5 minutes, then dropped, or dropped when the tab is no longer on that site (Chrome: when its origin changes), when a session ends or the host disconnects, or when a session that did not exist at the offer connects; it goes to the next request without a question only while one Claude session exists, else (or when the tab no longer qualifies) the user is asked. The question names the asking session's project and shows the site first, the page title second; each request has an id that the answer must carry, and a tab that cannot be shared leaves the request open so that the user can pick another. "Share tab" is enabled 0.8 s after the question appears (the popup can open by itself). Sharing also ends when the user moves the shared tab to another site themselves. Not mirrored: Chrome's end of sharing when a shared tab goes back to a page the user visited before sharing it. A shared tab stays in its own tab group, is never closed at session end, and loses its frame, cursor and hooks when sharing ends. `request_user_tab` cannot run inside `browser_batch` and has its own 115 s deadline. |
| list_downloads | `Found N downloads:\n\n1. <path>\n   state: complete\n   size: N bytes\n   from: <url without query>` |

gif_creator result texts (Chrome's exact wording not found in transcripts, ours):
`Started recording. Take a screenshot now to capture the initial state as the first frame.`,
`Stopped recording. N frames captured. Use action "export" to create the GIF.`,
`Exported name.gif (N frames, WxH, X KB) and downloaded it to <path>`, `... and dropped it at (x, y)`,
`Cleared the recording and discarded all frames.`

Other tools whose Chrome result text was not found in transcripts (ours):
- upload_image: `Uploaded image image.png (N KB) to file input ref_N`, `Dropped image name.png (N KB) at (x, y)` / `on element ref_N`
- list_connected_browsers: `{"browsers":[{"deviceId","name","osPlatform","isLocal","onThisComputer","inUse"}]}` (keys as Claude in Chrome prints them; `inUse` is ours). `name` follows Claude Code 2.1.285, which labels browsers by computer: `<computer name> · <Firefox profile>` (the profile folder without its random prefix, read from the crash-events folder Firefox gives its child processes; left out when Firefox does not set it), with the name from the extension options in front when the user changed it from `Firefox`.
- select_browser / switch_browser: `Selected browser "name" (id). Browser tools now use this browser.` / `Connected to browser "name" (id). ...`
- navigate: dialogs opened while the page loads are reported like action dialogs.
- read_network_requests: values of secret-looking query parameters (code, token, signature, X-Amz-*, ...) show as `REDACTED`.
