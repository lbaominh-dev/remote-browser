<img src="assets/icon.svg" width="64" height="64" alt="">

# remote-browser-platform

Created in [T3 Code](https://t3.codes).

## Create a workflow

In the dashboard, open **Workflows → New Workflow**, add browser actions in order, and select **Save Workflow**. Expand a workflow's steps in the list to see its settings. Click and type steps use CSS selectors so the saved definition can describe a page without a connected device.

An AI client connected to the platform's authenticated `/mcp` endpoint can save to the same list using `create_workflow`. For example:

```json
{
  "name": "Inspect demo page",
  "steps": [
    { "action": "navigate", "params": { "url": "https://example.com/" } },
    { "action": "snapshot", "params": {} }
  ]
}
```

Use **Refresh** on the Workflows tab to see definitions created through MCP. Both methods save the definition only. The existing **Run Workflow** button and `run_workflow` tool still run the built-in workflows.

## Queue a Facebook post or comment

1. Reload or install the current Chrome extension (`packages/extension`, version 0.3.0 or later), pair each browser under **Devices**, and attach it to a tab signed in to Facebook.
2. Under **Content**, save a text post template. Under **Jobs**, select that template and enter one Facebook group or home feed URL per line (up to 50). The Hub creates one job per distinct destination. For comments, enter one direct Facebook post permalink per line (up to 50) and the comment text. The Hub creates one job per distinct post, with the same comment on each.
3. Select one browser or one device tag. A tag assigns each job to one available browser with that tag. Leave the schedule blank to run when a browser is available, or choose a date and time in your local time zone.
4. Check **Jobs** for progress and the Facebook link. **Needs review** means the submission may have gone through, including when the Hub restarted after sending or Facebook reported moderation. Check the destination on Facebook; the Hub keeps the matching action blocked and does not send it again automatically.

Jobs snapshot the template text at creation, so edits and archiving only affect future jobs. Each browser runs one workflow at a time. The queue counts confirmed and unconfirmed submissions against each device's rolling one-hour and 24-hour limits, set under **Devices**. Comments with the same recognized post ID are deduplicated across devices. Posts with the same normalized text and destination URL are deduplicated; use a consistent group URL if Facebook exposes both a numeric and named address. Use **Jobs** when you need the queue's limits and duplicate protection.

The Hub stores these records in its existing SQLite database. Docker persists `/app/data/hub.db` via the `./data` mount. For a smoke test, use a group you control and two paired browsers: run a text post and a comment on an existing test post, verify both results on Facebook, then queue the same comment target on the other browser and check that the duplicate is skipped.
