import {
  forgetPresentation,
  initializePresentation,
  presentTab,
} from "./background/presentation.ts";
import {
  activeIntervalEnd,
  IDLE_THRESHOLD_SECONDS,
  isIdleState,
  isTrackedTabInUse,
  shownTabs,
  type ShownTab,
} from "./shared/activity.ts";
import {
  DEFAULT_SETTINGS,
  ignore,
  STORAGE_BLOCK_ALL_KEY,
  STORAGE_BLOCK_TRACKED_KEY,
  STORAGE_PENDING_MODE_KEY,
  STORAGE_SETTINGS_KEY,
  STORAGE_USAGE_KEY,
  TAB_EXCLUDED_KEY,
  TAB_INHERITED_KEY,
} from "./shared/constants.ts";
import {
  accrualCapMs,
  addActiveInterval,
  allowedExtensions,
  checkpointAtMs,
  effectiveLimitMs,
  extendUsage,
  freshDailyUsage,
  isCheckpointReached,
  isDailyBlocked,
  rollUsageToNow,
} from "./shared/daily.ts";
import { isLimitMode, isStrict, modeLabel, superstrictViolation } from "./shared/modes.ts";
import { validateSettings } from "./shared/settings.ts";
import { setTabExcluded, trackTabManually, transitionTabState } from "./shared/tracking.ts";
import type {
  DailyUsage,
  ExtendDuration,
  ExtensionRequest,
  ExtensionResponse,
  LimitMode,
  Settings,
  StatusSnapshot,
  TabTrackingState,
} from "./shared/types.ts";

const CHECKPOINT_ALARM = "screen-time-checkpoint";
/** Keyed by request type so the compiler rejects this map when a request type is added or removed. */
const REQUEST_TYPES: Record<ExtensionRequest["type"], true> = {
  "get-status": true,
  "save-settings": true,
  extend: true,
  "set-tab-excluded": true,
  "track-tab": true,
  "set-block-all": true,
  "set-block-tracked": true,
  "reset-today": true,
  "continue-checkpoint": true,
};
const tabStates = new Map<number, TabTrackingState>();

/** The parts of a status snapshot that are the same for every tab. */
type SharedStatus = Omit<StatusSnapshot, "currentTabTracked" | "currentTabExcluded">;

let settings: Settings = DEFAULT_SETTINGS;
let usage: DailyUsage = freshDailyUsage(Date.now());
/** Block-everything mode: all tabs are covered and the daily timer is paused. Persists until toggled off. */
let blockAll = false;
/** Block-tracked mode: tracked tabs are covered regardless of remaining time. Persists until toggled off. */
let blockTracked = false;
/** A mode switch requested while in superstrict mode; it takes effect when the next day begins. */
let pendingLimitMode: LimitMode | undefined;
/** The window that last had focus; it keeps this role while another application has focus. */
let lastFocusedWindowId = browser.windows.WINDOW_ID_NONE;
/** The active tab of the window that last had focus: the tab a request is about when it names none. */
let activeTabId: number | undefined;
/** The active tab of every window that isn't minimized; time runs while any of them is tracked. */
let shown: ShownTab[] = [];
/** No user input for `IDLE_THRESHOLD_SECONDS`. */
let userIdle = false;
let activeStartedAt: number | undefined;
let lastAccountingAt = Date.now();
let queue: Promise<unknown> = Promise.resolve();

function enqueue<T>(operation: () => Promise<T>): Promise<T> {
  const result = queue.then(operation, operation);
  queue = result.then(
    () => undefined,
    (error: unknown) => console.error("Screen Time operation failed", error),
  );
  return result;
}

/** Runs an event handler in order with all other state changes, once initialization has finished. */
function queueTask(task: () => Promise<void>): void {
  void enqueue(async () => {
    await ready;
    await task();
  });
}

async function initialize(): Promise<void> {
  const now = Date.now();
  const stored = await browser.storage.local.get([
    STORAGE_SETTINGS_KEY,
    STORAGE_USAGE_KEY,
    STORAGE_BLOCK_ALL_KEY,
    STORAGE_BLOCK_TRACKED_KEY,
    STORAGE_PENDING_MODE_KEY,
  ]);
  const storedPendingMode: unknown = stored[STORAGE_PENDING_MODE_KEY];
  pendingLimitMode = isLimitMode(storedPendingMode) ? storedPendingMode : undefined;
  blockAll = stored[STORAGE_BLOCK_ALL_KEY] === true;
  blockTracked = stored[STORAGE_BLOCK_TRACKED_KEY] === true;
  const rawUsage = stored[STORAGE_USAGE_KEY] as Partial<DailyUsage> | undefined;
  // Usage stored before checkpoints existed has no checkpoint base.
  const storedUsage: DailyUsage | undefined =
    rawUsage && ({ checkpointBaseMs: 0, ...rawUsage } as DailyUsage);

  if (stored[STORAGE_SETTINGS_KEY] !== undefined) {
    settings = validateSettings(stored[STORAGE_SETTINGS_KEY]);
  }
  usage = rollUsageToNow(storedUsage ?? freshDailyUsage(now), now);
  // The day changed while the browser was closed.
  if (storedUsage && storedUsage.dayKey !== usage.dayKey) beginNewDay();

  const [tabs, lastFocused, idleState] = await Promise.all([
    browser.tabs.query({}),
    browser.windows.getLastFocused(),
    browser.idle.queryState(IDLE_THRESHOLD_SECONDS),
    refreshShownTabs(),
  ]);
  lastFocusedWindowId = lastFocused.id ?? browser.windows.WINDOW_ID_NONE;
  userIdle = isIdleState(idleState);

  await Promise.all(
    tabs.map(async (tab) => {
      if (tab.id === undefined) return;
      const [inherited, excluded] = await Promise.all([
        browser.sessions.getTabValue(tab.id, TAB_INHERITED_KEY).catch(() => false),
        browser.sessions.getTabValue(tab.id, TAB_EXCLUDED_KEY).catch(() => false),
      ]);
      tabStates.set(
        tab.id,
        transitionTabState(
          { inherited: inherited === true, excluded: excluded === true, tracked: false },
          tab.url,
          settings.trackedHostnames,
          false,
        ),
      );
      if (tab.active && tab.windowId === lastFocusedWindowId) activeTabId = tab.id;
    }),
  );

  await browser.storage.local.set({
    [STORAGE_SETTINGS_KEY]: settings,
    [STORAGE_USAGE_KEY]: usage,
    [STORAGE_BLOCK_TRACKED_KEY]: blockTracked,
  });
  await savePendingMode();
  await initializePresentation();
  beginActiveSession(now);
  await refreshAllTabs();
}

const ready = initialize();

/** In-memory changes when a new day begins: pause if configured, and apply a pending mode switch. */
function beginNewDay(): void {
  if (settings.startDayPaused) blockTracked = true;
  if (pendingLimitMode !== undefined) {
    settings = { ...settings, limitMode: pendingLimitMode };
    pendingLimitMode = undefined;
  }
}

async function savePendingMode(): Promise<void> {
  if (pendingLimitMode === undefined) await browser.storage.local.remove(STORAGE_PENDING_MODE_KEY);
  else await browser.storage.local.set({ [STORAGE_PENDING_MODE_KEY]: pendingLimitMode });
}

function canAccumulate(): boolean {
  if (blockAll || blockTracked) return false;
  const isTracked = (tabId: number) => tabStates.get(tabId)?.tracked === true;
  return (
    isTrackedTabInUse(shown, isTracked, userIdle) &&
    !isDailyBlocked(usage, settings.dailyLimitMinutes) &&
    !isCheckpointReached(usage, settings)
  );
}

function beginActiveSession(now: number): void {
  activeStartedAt = canAccumulate() ? now : undefined;
}

/** Usage including the active interval that has not been settled yet. */
function accruedUsage(now: number): DailyUsage {
  if (activeStartedAt === undefined) return rollUsageToNow(usage, now);
  // Time the computer spent asleep doesn't count.
  const end = Math.max(activeStartedAt, activeIntervalEnd(lastAccountingAt, now));
  // Rolls over to a new day itself, counting only the part of the interval that falls in it; then
  // rolls to `now` in case the day changed during sleep.
  const accrued = rollUsageToNow(addActiveInterval(usage, activeStartedAt, end), now);
  // Accrual stops at the daily limit or the next checkpoint, whichever comes first.
  return { ...accrued, elapsedMs: Math.min(accrued.elapsedMs, accrualCapMs(accrued, settings)) };
}

async function saveUsage(): Promise<void> {
  await browser.storage.local.set({ [STORAGE_USAGE_KEY]: usage });
}

/** Folds the active interval into `usage` and stops accumulating; only writes storage if usage changed. */
async function settle(eventTime: number): Promise<number> {
  const now = Math.max(eventTime, lastAccountingAt);
  const previous = usage;
  // Before advancing `lastAccountingAt`, which tells how long accounting was suspended by sleep.
  usage = accruedUsage(now);
  lastAccountingAt = now;
  activeStartedAt = undefined;
  if (usage !== previous) {
    // A new day began: apply its changes before saving the rolled usage, so an interrupted write is
    // retried on startup.
    if (usage.dayKey !== previous.dayKey) {
      const modeChanges = pendingLimitMode !== undefined;
      beginNewDay();
      await browser.storage.local.set({
        [STORAGE_BLOCK_TRACKED_KEY]: blockTracked,
        ...(modeChanges ? { [STORAGE_SETTINGS_KEY]: settings } : {}),
      });
      if (modeChanges) await savePendingMode();
    }
    await saveUsage();
  }
  return now;
}

/** Settles usage up to the event, applies a state change, then resumes accounting under the new state. */
async function accounted(eventTime: number, apply: () => Promise<void> | void): Promise<void> {
  const now = await settle(eventTime);
  try {
    await apply();
  } finally {
    beginActiveSession(now);
  }
}

function sharedStatus(): SharedStatus {
  const current = accruedUsage(Math.max(Date.now(), lastAccountingAt));
  return {
    settings,
    usage: current,
    effectiveLimitMs: effectiveLimitMs(current, settings.dailyLimitMinutes),
    blocked: isDailyBlocked(current, settings.dailyLimitMinutes),
    checkpointAtMs: checkpointAtMs(current, settings.checkpointMinutes),
    checkpointReached: isCheckpointReached(current, settings),
    blockAll,
    blockTracked,
    pendingLimitMode,
  };
}

function snapshot(tabId = activeTabId, shared = sharedStatus()): StatusSnapshot {
  const state = tabId === undefined ? undefined : tabStates.get(tabId);
  return {
    ...shared,
    currentTabTracked: state?.tracked === true,
    currentTabExcluded: state?.excluded === true,
  };
}

async function refreshTab(tabId: number, shared = sharedStatus()): Promise<void> {
  await presentTab(tabId, tabStates.get(tabId), snapshot(tabId, shared));
}

/** Reapplies everything a tab displays, e.g. after Firefox reset its toolbar values or it loaded a new document. */
async function representTab(tabId: number): Promise<void> {
  forgetPresentation(tabId);
  await refreshTab(tabId);
}

async function refreshAllTabs(): Promise<void> {
  const shared = sharedStatus();
  await Promise.all([...tabStates.keys()].map((tabId) => refreshTab(tabId, shared)));
}

/** Stores a per-tab flag with the tab's session, so it survives restarts and tab restores. */
async function persistTabFlag(tabId: number, key: string, value: boolean): Promise<void> {
  await browser.sessions.setTabValue(tabId, key, value).catch(ignore);
}

async function checkpoint(): Promise<void> {
  const previous = usage;
  // Also catches windows minimized or restored while another application had focus, which fires no event.
  await accounted(Date.now(), refreshShownTabs);
  // With no active tracked tab and no day rollover, nothing visible can have changed.
  if (usage !== previous) await refreshAllTabs();
}

async function setTabState(
  tabId: number,
  url: string | undefined,
  typedNavigation: boolean,
): Promise<void> {
  const previous = tabStates.get(tabId);
  const next = transitionTabState(previous, url, settings.trackedHostnames, typedNavigation);
  tabStates.set(tabId, next);
  await Promise.all([
    previous?.inherited !== next.inherited &&
      persistTabFlag(tabId, TAB_INHERITED_KEY, next.inherited),
    previous?.excluded !== next.excluded && persistTabFlag(tabId, TAB_EXCLUDED_KEY, next.excluded),
  ]);
}

async function selectActiveTab(windowId: number): Promise<void> {
  const [tab] = await browser.tabs.query({ active: true, windowId });
  activeTabId = tab?.id;
}

async function refreshShownTabs(): Promise<void> {
  const [windows, activeTabs] = await Promise.all([
    browser.windows.getAll(),
    browser.tabs.query({ active: true }),
  ]);
  shown = shownTabs(windows, activeTabs);
}

async function saveSettings(candidate: unknown): Promise<void> {
  const next = validateSettings(candidate);
  const violation = superstrictViolation(settings, next);
  if (violation) throw new Error(violation);
  const limitLifted =
    isDailyBlocked(usage, settings.dailyLimitMinutes) &&
    !isDailyBlocked(usage, next.dailyLimitMinutes);
  const restartCheckpoint = limitLifted || next.checkpointMinutes !== settings.checkpointMinutes;
  // Superstrict mode can't be left on the day it is on: a switch away is deferred to the next day.
  if (settings.limitMode === "superstrict") {
    pendingLimitMode = next.limitMode === "superstrict" ? undefined : next.limitMode;
    settings = { ...next, limitMode: "superstrict" };
  } else {
    pendingLimitMode = undefined;
    settings = next;
  }
  await browser.storage.local.set({ [STORAGE_SETTINGS_KEY]: settings });
  await savePendingMode();
  // A changed checkpoint counts from now, so turning it on never pauses straight away. The same goes
  // for raising a reached limit, which would otherwise uncover a checkpoint that is already due.
  if (restartCheckpoint) usage = { ...usage, checkpointBaseMs: usage.elapsedMs };
  // Strict modes have no "allow for today", so one granted earlier in regular mode ends here.
  const endsAllowForToday = isStrict(settings.limitMode) && usage.blockingDisabled;
  if (endsAllowForToday) usage = { ...usage, blockingDisabled: false };
  if (restartCheckpoint || endsAllowForToday) await saveUsage();
  const tabs = await browser.tabs.query({});
  await Promise.all(
    tabs.flatMap((tab) => (tab.id === undefined ? [] : [setTabState(tab.id, tab.url, false)])),
  );
}

async function setBlockAll(enabled: boolean): Promise<void> {
  blockAll = enabled;
  await browser.storage.local.set({ [STORAGE_BLOCK_ALL_KEY]: blockAll });
}

async function setBlockTracked(enabled: boolean): Promise<void> {
  blockTracked = enabled;
  await browser.storage.local.set({ [STORAGE_BLOCK_TRACKED_KEY]: blockTracked });
}

async function setTabExclusion(tabId: number, excluded: boolean): Promise<void> {
  if (excluded) {
    if (settings.limitMode === "superstrict") {
      throw new Error("Superstrict mode doesn't allow removing tabs from tracking.");
    }
    // Strict mode only guards the limit itself: while time remains, the tab may still leave tracking.
    if (settings.limitMode === "strict" && isDailyBlocked(usage, settings.dailyLimitMinutes)) {
      throw new Error("Strict mode doesn't allow removing tabs from tracking once time is up.");
    }
  }
  const tab = await browser.tabs.get(tabId);
  tabStates.set(
    tabId,
    setTabExcluded(tabStates.get(tabId), tab.url, settings.trackedHostnames, excluded),
  );
  await persistTabFlag(tabId, TAB_EXCLUDED_KEY, excluded);
}

/** Starts tracking a tab at the user's request, whatever its URL. */
async function trackTab(tabId: number): Promise<void> {
  tabStates.set(tabId, trackTabManually());
  await Promise.all([
    persistTabFlag(tabId, TAB_INHERITED_KEY, true),
    persistTabFlag(tabId, TAB_EXCLUDED_KEY, false),
  ]);
}

async function extend(durationMinutes: ExtendDuration): Promise<void> {
  if (blockAll) throw new Error("Turn off block-everything mode first.");
  if (blockTracked) throw new Error("Turn off block-tracked mode first.");
  const strict = isStrict(settings.limitMode);
  if (!allowedExtensions(strict, usage).includes(durationMinutes)) {
    throw new Error(
      strict
        ? `${modeLabel(settings.limitMode)} mode allows a single 5 minute extension per day.`
        : "Invalid extension duration.",
    );
  }
  usage = extendUsage(usage, durationMinutes);
  await saveUsage();
}

/** Starts today over: clears used time and any extensions granted today. */
async function resetToday(): Promise<void> {
  if (isStrict(settings.limitMode)) {
    throw new Error(`${modeLabel(settings.limitMode)} mode doesn't allow resetting today's usage.`);
  }
  usage = freshDailyUsage(Date.now());
  await saveUsage();
}

/** Resumes tracked time after a checkpoint; the next one is counted from here. */
async function continueCheckpoint(): Promise<void> {
  if (!isCheckpointReached(usage, settings)) throw new Error("No checkpoint to continue from.");
  usage = { ...usage, checkpointBaseMs: usage.elapsedMs };
  await saveUsage();
}

/** Requests cross a messaging boundary, so their fields are checked at runtime despite their static types. */
function requireBoolean(value: unknown, message: string): boolean {
  if (typeof value !== "boolean") throw new Error(message);
  return value;
}

function requireNumber(value: unknown, message: string): number {
  if (typeof value !== "number") throw new Error(message);
  return value;
}

async function applyRequest(
  request: Exclude<ExtensionRequest, { type: "get-status" }>,
): Promise<void> {
  switch (request.type) {
    case "save-settings":
      return saveSettings(request.settings);
    case "set-block-all":
      return setBlockAll(requireBoolean(request.enabled, "Invalid block-everything request."));
    case "set-block-tracked":
      return setBlockTracked(requireBoolean(request.enabled, "Invalid block-tracked request."));
    case "set-tab-excluded":
      return setTabExclusion(
        requireNumber(request.tabId, "Invalid tab request."),
        requireBoolean(request.excluded, "Invalid tab request."),
      );
    case "track-tab":
      return trackTab(requireNumber(request.tabId, "Invalid tab request."));
    case "extend":
      return extend(request.durationMinutes);
    case "reset-today":
      return resetToday();
    case "continue-checkpoint":
      return continueCheckpoint();
  }
}

function isExtensionRequest(message: unknown): message is ExtensionRequest {
  if (typeof message !== "object" || message === null) return false;
  const { type } = message as { type?: unknown };
  return typeof type === "string" && Object.hasOwn(REQUEST_TYPES, type);
}

browser.idle.setDetectionInterval(IDLE_THRESHOLD_SECONDS);
browser.idle.onStateChanged.addListener((state) => {
  const eventTime = Date.now();
  queueTask(() =>
    accounted(eventTime, () => {
      userIdle = isIdleState(state);
    }),
  );
});

void browser.alarms.create(CHECKPOINT_ALARM, { periodInMinutes: 0.25 });
browser.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === CHECKPOINT_ALARM) queueTask(checkpoint);
});

browser.tabs.onCreated.addListener((tab) => {
  queueTask(async () => {
    if (tab.id === undefined) return;
    const openerTracked =
      tab.openerTabId !== undefined && tabStates.get(tab.openerTabId)?.tracked === true;
    const state = transitionTabState(
      { inherited: openerTracked, excluded: false, tracked: openerTracked },
      tab.url,
      settings.trackedHostnames,
      false,
    );
    tabStates.set(tab.id, state);
    if (state.inherited) await persistTabFlag(tab.id, TAB_INHERITED_KEY, true);
    await refreshTab(tab.id);
  });
});

browser.webNavigation.onCommitted.addListener((details) => {
  if (details.frameId !== 0) return;
  const typedNavigation =
    details.transitionType === "typed" || details.transitionQualifiers.includes("from_address_bar");
  queueTask(async () => {
    await accounted(details.timeStamp, () =>
      setTabState(details.tabId, details.url, typedNavigation),
    );
    // Firefox resets per-tab toolbar values on navigation, and the new document has no overlay yet.
    await representTab(details.tabId);
  });
});

browser.tabs.onActivated.addListener((activeInfo) => {
  const eventTime = Date.now();
  queueTask(async () => {
    await accounted(eventTime, async () => {
      if (activeInfo.windowId === lastFocusedWindowId) activeTabId = activeInfo.tabId;
      await refreshShownTabs();
    });
    await refreshTab(activeInfo.tabId);
  });
});

browser.windows.onFocusChanged.addListener((windowId) => {
  const eventTime = Date.now();
  queueTask(async () => {
    await accounted(eventTime, async () => {
      // Losing focus to another application changes nothing shown, but minimizing a window also moves focus.
      if (windowId !== browser.windows.WINDOW_ID_NONE) {
        lastFocusedWindowId = windowId;
        await selectActiveTab(windowId);
      }
      await refreshShownTabs();
    });
    await refreshAllTabs();
  });
});

browser.tabs.onRemoved.addListener((tabId) => {
  const eventTime = Date.now();
  queueTask(() =>
    accounted(eventTime, () => {
      tabStates.delete(tabId);
      forgetPresentation(tabId);
      if (activeTabId === tabId) activeTabId = undefined;
      shown = shown.filter((tab) => tab.id !== tabId);
    }),
  );
});

browser.tabs.onReplaced.addListener((addedTabId, removedTabId) => {
  const eventTime = Date.now();
  queueTask(async () => {
    await accounted(eventTime, async () => {
      const previous = tabStates.get(removedTabId);
      tabStates.delete(removedTabId);
      forgetPresentation(removedTabId);
      const tab = await browser.tabs.get(addedTabId);
      tabStates.set(
        addedTabId,
        transitionTabState(previous, tab.url, settings.trackedHostnames, false),
      );
      if (activeTabId === removedTabId) activeTabId = addedTabId;
      shown = shown.map((shownTab) =>
        shownTab.id === removedTabId ? { ...shownTab, id: addedTabId } : shownTab,
      );
      if (previous?.inherited) await persistTabFlag(addedTabId, TAB_INHERITED_KEY, true);
      if (previous?.excluded) await persistTabFlag(addedTabId, TAB_EXCLUDED_KEY, true);
    });
    await representTab(addedTabId);
  });
});

browser.tabs.onUpdated.addListener(
  (_tabId, _changeInfo, tab) => {
    // Sound only matters for shown tabs, and only while the user is idle, but it is cheap to track.
    if (!tab.active) return;
    const eventTime = Date.now();
    queueTask(() => accounted(eventTime, refreshShownTabs));
  },
  { properties: ["audible", "mutedInfo"] },
);

browser.runtime.onMessage.addListener(
  (message: unknown, sender): Promise<ExtensionResponse> | undefined => {
    if (!isExtensionRequest(message)) return undefined;

    return enqueue(async () => {
      await ready;
      try {
        if (message.type === "get-status") {
          // A content script asks once per document load: a good moment to reapply its tab's toolbar values.
          if (sender.tab?.id !== undefined) await representTab(sender.tab.id);
        } else {
          await accounted(Date.now(), () => applyRequest(message));
          await refreshAllTabs();
        }
        const statusTabId =
          ("tabId" in message ? message.tabId : undefined) ?? sender.tab?.id ?? activeTabId;
        return { ok: true, status: snapshot(statusTabId) };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : "Unknown error" };
      }
    });
  },
);
