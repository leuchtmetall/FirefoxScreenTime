> [!NOTE]
> AI usage disclosure: Most of the code in this project is AI generated.

# Firefox Screen Time

A Firefox extension to limit screen time for selected urls, including tabs opened from these.

## Development

Install dependencies:

```bash
bun install
```

Build the extension:

```bash
bun run build
```

Watch source and public files:

```bash
bun run dev
```

Run checks:

```bash
bun run test
bun run typecheck
```

Launch a temporary Firefox profile with the extension:

```bash
bun run firefox
```

Alternatively, build with `bun run build`, open `about:debugging#/runtime/this-firefox`, select **Load Temporary Add-on**, and choose `dist/manifest.json`. After rebuilding, use **Reload** on that page.

## Behavior

- Time accumulates while the active tab of any Firefox window that isn't minimized is tracked, whether or not Firefox has focus and whether or not the window is hidden behind other windows.
- After 5 minutes without keyboard or mouse input, time pauses until input resumes, unless a shown tracked tab is playing sound (and isn't muted), such as a video being watched.
- Configured hostnames include their subdomains and share one daily allowance.
- A new tab opened by a tracked tab inherits tracking, including across ordinary navigations.
- Typing a non-tracked URL into an inherited tab removes its inherited tracking.
- The popup's **Stop tracking this tab** button removes the current tab from tracking, including across later navigations to tracked sites via links, until a tracked URL is typed into the address bar; **Track this tab again** also undoes it.
- On an untracked tab, the same button reads **Track this tab** and starts tracking it whatever its URL. Such a tab behaves like one opened from a tracked tab: it stays tracked across ordinary navigations until a non-tracked URL is typed into it.
- At the limit, an opaque overlay blocks interaction and visibility without replacing or unloading the document.
- The overlay can add 5 or 15 minutes, or disable blocking until local midnight.
- With the **Mode** setting on **Strict**, the overlay offers only a single 5-minute extension per day. Extra time already granted that day counts as that extension, and switching to strict ends an active "allow for today". **Reset today** also restores the extension.
- **Superstrict** mode adds to strict mode's rules: tracked tabs can't be removed from tracking, the daily allowance can't be raised, and tracked sites can't be removed (adding sites and lowering the allowance still work). Switching from superstrict to another mode takes effect only at the start of the next local day; the popup shows the pending switch until then, and choosing Superstrict again cancels it. Activating superstrict asks for confirmation in the popup.
- The **Checkpoint** setting (minutes; 0 is off) pauses tracked tabs after every that many minutes of tracked time, as a reminder of the time left. The overlay shows used and remaining time; **Continue** on the overlay, or the popup's play button, resumes, and the next checkpoint counts from there. Changing the setting, extending the time, or raising the daily limit once time is up starts counting anew. Checkpoints apply in every mode and also after "Allow for today"; when the daily limit comes first, the time-up overlay shows instead.
- The popup's **Block everything** button covers every web page, tracked or not, with an overlay. In this mode the daily timer is paused and the regular-mode state (used time, extensions) is left untouched. **Back to regular mode** turns it off. The mode stays on across browser restarts until you turn it off.
- The popup's pause button next to the timer (**Block tracked sites**) covers every tracked tab with an overlay, regardless of the remaining time. The daily timer is paused and no extensions are offered; pressing it again (shown as a play button) turns it off. Like block-everything mode, it persists across browser restarts.
- With the **Start every day paused** setting on, block-tracked mode is turned on automatically at the start of each local day (or on the first browser start of the day), so tracked sites stay covered until you press the play button. Turning the setting on takes effect from the next day.

## Permissions

- `storage`: stores configuration and daily usage.
- `alarms`: checkpoints active time every 15 seconds and detects day rollover.
- `webNavigation`: identifies committed and explicitly typed top-level navigations.
- `sessions`: stores inherited tracking on each tab without relying on reusable numeric tab IDs.
- `idle`: pauses the timer after 2 minutes without input or while the screen is locked (unless a shown tracked tab plays sound). Time the computer spends asleep is never counted.
- `<all_urls>` host access: injects the visual blocker and evaluates child tabs, which may navigate to any HTTP or HTTPS URL. The extension does not inspect or modify subresource requests.
