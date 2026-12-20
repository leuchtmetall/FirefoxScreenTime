import { describe, expect, test } from "bun:test";
import { DEFAULT_SETTINGS } from "../src/shared/constants.ts";
import { freshDailyUsage } from "../src/shared/daily.ts";
import { isReloadShortcut, overlayViewKey } from "../src/shared/overlay.ts";

const usage = freshDailyUsage(new Date(2026, 10, 19, 12).getTime());
const effectiveLimitMs = 30 * 60_000;
const regular = { settings: DEFAULT_SETTINGS, usage, effectiveLimitMs };
const strict = {
  settings: { ...DEFAULT_SETTINGS, limitMode: "strict" as const },
  usage,
  effectiveLimitMs,
};
const superstrict = {
  settings: { ...DEFAULT_SETTINGS, limitMode: "superstrict" as const },
  usage,
  effectiveLimitMs,
};

describe("overlay view key", () => {
  test("changes the time-up view when switching between regular and strict mode", () => {
    expect(overlayViewKey("limit", regular)).not.toBe(overlayViewKey("limit", strict));
  });

  test("changes the time-up view when switching between strict and superstrict mode", () => {
    expect(overlayViewKey("limit", strict)).not.toBe(overlayViewKey("limit", superstrict));
  });

  test("changes the strict time-up view once today's extension is used", () => {
    const extended = { ...strict, usage: { ...usage, extraMs: 5 * 60_000 } };
    expect(overlayViewKey("limit", strict)).not.toBe(overlayViewKey("limit", extended));
  });

  test("changes the checkpoint view with the remaining time and the checkpoint length", () => {
    const at = { ...regular, settings: { ...DEFAULT_SETTINGS, checkpointMinutes: 10 } };
    const later = { ...at, usage: { ...usage, elapsedMs: 20 * 60_000 } };
    const longer = { ...at, settings: { ...at.settings, checkpointMinutes: 15 } };
    const open = { ...at, usage: { ...usage, blockingDisabled: true } };
    const key = overlayViewKey("checkpoint", at);
    expect(key).not.toBe(overlayViewKey("checkpoint", later));
    expect(key).not.toBe(overlayViewKey("checkpoint", longer));
    expect(key).not.toBe(overlayViewKey("checkpoint", open));
    expect(key).not.toBe(overlayViewKey("limit", at));
  });

  test("ignores settings for the block modes and no overlay", () => {
    expect(overlayViewKey("block-all", regular)).toBe(overlayViewKey("block-all", strict));
    expect(overlayViewKey("block-tracked", regular)).toBe(overlayViewKey("block-tracked", strict));
    expect(overlayViewKey(undefined, strict)).toBeUndefined();
  });
});

describe("reload shortcut", () => {
  const key = (
    key: string,
    modifiers: Partial<Record<"ctrlKey" | "metaKey" | "altKey", boolean>> = {},
  ) => ({
    key,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    ...modifiers,
  });

  test("recognises Cmd+R, Ctrl+Shift+R and F5", () => {
    expect(isReloadShortcut(key("r", { metaKey: true }))).toBe(true);
    expect(isReloadShortcut(key("R", { ctrlKey: true }))).toBe(true);
    expect(isReloadShortcut(key("F5"))).toBe(true);
  });

  test("leaves other keys blocked", () => {
    expect(isReloadShortcut(key("r"))).toBe(false);
    expect(isReloadShortcut(key("r", { metaKey: true, altKey: true }))).toBe(false);
    expect(isReloadShortcut(key("ArrowDown", { metaKey: true }))).toBe(false);
  });
});
