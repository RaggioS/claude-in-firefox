# Claude in Chrome output parity

Exact result formats of Claude in Chrome, taken from real tool results (Claude Code transcripts, 2026-09/10).
claude-in-firefox must produce the same text so that switching browsers changes nothing for the model.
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
| tabs_create_mcp | `Created new tab. Tab ID: N` + tab context with `Executed on tabId: N` |
| tabs_create_mcp, group gone | error `This session's tab group no longer exists (tabs were closed). Call tabs_context_mcp with createIfEmpty: true to create a new one.` |
| tabs_close_mcp | `Closed tab N. Group is now empty (auto-removed).` or `Closed tab N. K tab(s) remain.` + tab context |
| navigate | `Navigated to URL`; `Navigated back to URL` / `Navigated forward to URL` |
| navigate without tabId | as above, plus block: `\nTab context (from front-loaded tabs_context_mcp):\n{json}\nTabs in this group were opened for this task and are yours to clean up: close each with tabs_close_mcp once you no longer need it and before finishing, unless the user asked to see it or wants it kept open.` (Firefox appends: ` When this Claude Code session ends, Firefox closes the tabs the user never opened: to leave one for the user, tell them to open it.`) |
| computer screenshot | `Successfully captured screenshot (WxH, jpeg) - ID: ss_xxxxxxxxx`; with scale<1: `... - ID: ss_x — 0.5-scale view; coordinate frame: 1440x644.` |
| computer zoom | `Successfully captured zoomed screenshot of region (x0,y0) to (x1,y1) - WxH pixels` |
| left_click | `Clicked at (x, y)` / `Clicked on element ref_N` |
| double_click / triple_click | `Double-clicked at (x, y)` / `Triple-clicked on element ref_N` |
| right_click | `Right-clicked at (x, y)` (unverified, by analogy) |
| hover | `Hovered at (x, y)` / `Hovered over element ref_N` |
| type | `Typed "text"` |
| key | `Pressed 2 keys: Escape Tab`, `Pressed 1 key: Return`, `Pressed 1 key: Tab (repeated 3 times)` |
| scroll | `Scrolled down by 10 ticks at (x, y)` followed by a screenshot image block |
| scroll_to | `Scrolled to element with reference: ref_N` |
| left_click_drag | `Dragged from (x0, y0) to (x1, y1)` |
| wait | `Waited for 3 seconds`; singular `Waited for 1 second` (verified) |
| unknown ref | error `No element found with reference: "ref_N". The element may have been removed from the page.` |
| read_page | lines `role "name" [ref_N] attr="v"`, one leading space per depth level, then `\n\nViewport: WxH` |
| find | `Found 2 matching elements\n\n- ref_N: role "name" (tag-or-type) - why it matches`; 1 → `Found 1 matching element`; >20 → `Found 20 matching elements (showing first 20, use a more specific query to narrow results)` |
| form_input | `Set text value to "x" (previous: "")`, `Set date to "2026-09-26" (previous: 2026-10-01)` |
| get_page_text | `Title: T\nURL: U\nSource element: <main>\n---\n<innerText>` (source = main content element, else `<body>`) |
| javascript_tool | raw value; strings unquoted, objects as 2-space JSON; empty string → empty text |
| javascript_tool error | error `JavaScript execution error: TypeError: message\n    at <anonymous>:11:39` |
| read_console_messages | `Found 2 console messages:\n\n[1] [14:40:34] [ERROR] (source:line:col)\nmessage\n\n[2] ...` |
| read_console_messages, none | `No console messages found for this tab.\n\nNote: Console tracking starts when this tool is first called. If the page loaded before calling this tool, you may need to refresh the page to capture console messages from page load.` |
| read_network_requests | `Found 5 network requests (filtered by URL pattern: "x"):\n\n1. url: U\n   method: GET\n   statusCode: 200\n\n2. ...` |
| read_network_requests, none | `No requests matching "x" found for this tab.\n\nNote: Network tracking starts when this tool is first called. If the page loaded before calling this tool, you may need to refresh the page or perform actions that trigger network requests.` |
| resize_window | `Successfully resized window containing tab N to WxH pixels` (no tab context); when the tab shared the user's window it first moves to a window of its own and `. The tab was moved to a window of its own, so the user's window keeps its size` is appended |
| file_upload | `Uploaded 1 file(s) to file input: name.pdf (0 KB total)` |
| browser_batch | each item `[tool] text` or `[computer:action] text`, images interleaved, one tab context at the end; consecutive item texts share one block, one item per line (clients show adjacent blocks run together) |

## Errors

- Tab outside the group: `Tab N is not in Claude's tab group for this session. Tools can only target tabs inside the group. Call tabs_context_mcp to list valid tabs (or create the group with createIfEmpty: true), or tabs_create_mcp to add a tab.`
- Internal page: `Can't interact with browser-internal or unparseable URLs. Navigate to a web page first.`
- Group gone (tabs_create_mcp after all session tabs were closed): `This session's tab group no longer exists (tabs were closed). Call tabs_context_mcp with createIfEmpty: true to create a new one.`
- Timeout: `The "<tool>" tool did not respond in time. ... The page may also be loading or unresponsive, or <browser> may be waiting for the user. Try a lighter operation (e.g., "get_page_text" instead of a screenshot) once. ...`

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
| tabs_context_mcp `createIfEmpty`, tabs_create_mcp | deliberate difference: the tab opens in the background of the user's current window, not in a new window; tabs the user never opened close when Claude Code ends the session |
| JSON documents in session tabs | served as plain text, so Firefox shows the raw JSON like Chrome does (its built-in JSON viewer is a privileged page that no extension can read); the user's own tabs keep the viewer |
| navigate to a `data:` URL | refused with an explanation: Firefox does not let extensions open `data:` URLs in a tab |
| list_downloads | `Found N downloads:\n\n1. <path>\n   state: complete\n   size: N bytes\n   from: <url without query>` |

gif_creator result texts (Chrome's exact wording not found in transcripts, ours):
`Started recording. Take a screenshot now to capture the initial state as the first frame.`,
`Stopped recording. N frames captured. Use action "export" to create the GIF.`,
`Exported name.gif (N frames, WxH, X KB) and downloaded it to <path>`, `... and dropped it at (x, y)`,
`Cleared the recording and discarded all frames.`

Other tools whose Chrome result text was not found in transcripts (ours):
- upload_image: `Uploaded image image.png (N KB) to file input ref_N`, `Dropped image name.png (N KB) at (x, y)` / `on element ref_N`
- list_connected_browsers: `{"browsers":[{"deviceId","name","platform","isLocal","onThisComputer","inUse"}]}`
- select_browser / switch_browser: `Selected browser "name" (id). Browser tools now use this browser.` / `Connected to browser "name" (id). ...`
- shortcuts_list: `{"shortcuts":[{"id","command","description","isWorkflow"}]}`; shortcuts_execute returns the saved prompt bound to the tab
  (Firefox has no side panel agent), shortcuts are `~/.claude-in-firefox/shortcuts/<command>.md`.
- navigate: dialogs opened while the page loads are reported like action dialogs.
- read_network_requests: values of secret-looking query parameters (code, token, signature, X-Amz-*, ...) show as `REDACTED`.
