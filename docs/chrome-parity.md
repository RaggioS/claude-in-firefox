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
| navigate without tabId | as above, plus block: `\nTab context (from front-loaded tabs_context_mcp):\n{json}\nTabs in this group were opened for this task and are yours to clean up: close each with tabs_close_mcp once you no longer need it and before finishing, unless the user asked to see it or wants it kept open.` |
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
| wait | `Waited for 3 seconds` |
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
| resize_window | `Successfully resized window containing tab N to WxH pixels` (no tab context) |
| file_upload | `Uploaded 1 file(s) to file input: name.pdf (0 KB total)` |
| browser_batch | each item `[tool] text` or `[computer:action] text`, images interleaved, one tab context at the end |

## Errors

- Tab outside the group: `Tab N is not in Claude's tab group for this session. Tools can only target tabs inside the group. Call tabs_context_mcp to list valid tabs (or create the group with createIfEmpty: true), or tabs_create_mcp to add a tab.`
- Internal page: `Can't interact with browser-internal or unparseable URLs. Navigate to a web page first.`
- Timeout: `The "<tool>" tool did not respond in time. ... The page may also be loading or unresponsive, or <browser> may be waiting for the user. Try a lighter operation (e.g., "get_page_text" instead of a screenshot) once. ...`
