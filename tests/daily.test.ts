import { describe, expect, test } from "bun:test";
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
  localDayKey,
  rollUsageToNow,
  startOfLocalDay,
} from "../src/shared/daily.ts";

describe("daily accounting", () => {
  test("adds an active interval", () => {
    const now = new Date(2026, 7, 22, 12).getTime();
    const usage = freshDailyUsage(now);
    expect(addActiveInterval(usage, now - 5_000, now).elapsedMs).toBe(5_000);
  });

  test("resets usage and extensions on a new local day", () => {
    const yesterday = new Date(2026, 7, 21, 23, 59).getTime();
    const today = new Date(2026, 7, 22, 0, 1).getTime();
    const usage = {
      ...freshDailyUsage(yesterday),
      elapsedMs: 60_000,
      extraMs: 300_000,
      blockingDisabled: true,
    };
    expect(rollUsageToNow(usage, today)).toEqual(freshDailyUsage(today));
  });

  test("counts only today's portion of an interval crossing midnight", () => {
    const now = new Date(2026, 7, 22, 0, 0, 10).getTime();
    const usage = freshDailyUsage(new Date(2026, 7, 21, 23, 59).getTime());
    expect(addActiveInterval(usage, now - 20_000, now).elapsedMs).toBe(now - startOfLocalDay(now));
  });

  test("uses base and temporary allowance", () => {
    const now = Date.now();
    const usage = { ...freshDailyUsage(now), elapsedMs: 35 * 60_000, extraMs: 5 * 60_000 };
    expect(effectiveLimitMs(usage, 30)).toBe(35 * 60_000);
    expect(isDailyBlocked(usage, 30)).toBe(true);
    expect(isDailyBlocked({ ...usage, blockingDisabled: true }, 30)).toBe(false);
  });

  test("strict mode allows a single 5-minute extension per day", () => {
    expect(allowedExtensions(false, { extraMs: 20 * 60_000 })).toEqual([5, 15, "rest-of-day"]);
    expect(allowedExtensions(true, { extraMs: 0 })).toEqual([5]);
    expect(allowedExtensions(true, { extraMs: 5 * 60_000 })).toEqual([]);
  });

  test("uses a stable local date key", () => {
    const timestamp = new Date(2026, 0, 2, 23, 59).getTime();
    expect(localDayKey(timestamp)).toBe("2026-01-02");
  });
});

describe("checkpoints", () => {
  const minute = 60_000;
  const usage = {
    ...freshDailyUsage(new Date(2026, 7, 22, 12).getTime()),
    checkpointBaseMs: 5 * minute,
  };
  const settings = { dailyLimitMinutes: 30, checkpointMinutes: 10 };

  test("fall every interval after the last continue, and are off at 0", () => {
    expect(checkpointAtMs(usage, 10)).toBe(15 * minute);
    expect(checkpointAtMs(usage, 0)).toBeUndefined();
  });

  test("are reached at the checkpoint unless the daily limit is reached too", () => {
    expect(isCheckpointReached({ ...usage, elapsedMs: 15 * minute - 1 }, settings)).toBe(false);
    expect(isCheckpointReached({ ...usage, elapsedMs: 15 * minute }, settings)).toBe(true);
    expect(
      isCheckpointReached(
        { ...usage, elapsedMs: 15 * minute },
        { ...settings, checkpointMinutes: 0 },
      ),
    ).toBe(false);
    const atLimit = { ...usage, checkpointBaseMs: 20 * minute, elapsedMs: 30 * minute };
    expect(isCheckpointReached(atLimit, settings)).toBe(false);
  });

  test("count anew from an extension, so none is reached right after it", () => {
    // Limit and checkpoint coincide: without the reset, extending would uncover the checkpoint.
    const atLimit = { ...usage, checkpointBaseMs: 20 * minute, elapsedMs: 30 * minute };
    for (const duration of [5, 15, "rest-of-day"] as const) {
      const extended = extendUsage(atLimit, duration);
      expect(isDailyBlocked(extended, settings.dailyLimitMinutes)).toBe(false);
      expect(isCheckpointReached(extended, settings)).toBe(false);
      expect(checkpointAtMs(extended, settings.checkpointMinutes)).toBe(40 * minute);
    }
  });

  test("cap accrual before the daily limit, also when blocking is disabled for today", () => {
    expect(accrualCapMs(usage, settings)).toBe(15 * minute);
    expect(accrualCapMs({ ...usage, checkpointBaseMs: 25 * minute }, settings)).toBe(30 * minute);
    expect(accrualCapMs(usage, { ...settings, checkpointMinutes: 0 })).toBe(30 * minute);
    const open = { ...usage, blockingDisabled: true };
    expect(accrualCapMs(open, settings)).toBe(15 * minute);
    expect(accrualCapMs(open, { ...settings, checkpointMinutes: 0 })).toBe(
      Number.POSITIVE_INFINITY,
    );
  });
});
