import { describe, expect, test } from "bun:test";
import { overlayMode } from "../src/shared/overlay.ts";
import { setTabExcluded, trackTabManually, transitionTabState } from "../src/shared/tracking.ts";

const configured = ["example.com"];

describe("tab tracking transitions", () => {
  test("tracks configured URLs directly", () => {
    expect(
      transitionTabState(undefined, "https://www.example.com/page", configured, false),
    ).toEqual({
      inherited: false,
      excluded: false,
      tracked: true,
    });
  });

  test("retains tracking through normal navigation in an inherited tab", () => {
    const previous = { inherited: true, excluded: false, tracked: true };
    expect(transitionTabState(previous, "https://another.test", configured, false).tracked).toBe(
      true,
    );
  });

  test("clears inheritance when a non-tracked URL is typed", () => {
    const previous = { inherited: true, excluded: false, tracked: true };
    expect(transitionTabState(previous, "https://another.test", configured, true)).toEqual({
      inherited: false,
      excluded: false,
      tracked: false,
    });
  });

  test("keeps an inherited tab tracked when a configured URL is typed", () => {
    const previous = { inherited: true, excluded: false, tracked: true };
    expect(transitionTabState(previous, "https://example.com", configured, true).tracked).toBe(
      true,
    );
  });

  test("stops direct tracking after normal navigation away", () => {
    const previous = { inherited: false, excluded: false, tracked: true };
    expect(transitionTabState(previous, "https://another.test", configured, false).tracked).toBe(
      false,
    );
  });

  test("excluded tabs stay untracked across navigations to configured URLs", () => {
    const excluded = setTabExcluded(
      { inherited: true, excluded: false, tracked: true },
      "https://example.com",
      configured,
      true,
    );
    expect(excluded.tracked).toBe(false);
    expect(transitionTabState(excluded, "https://example.com/other", configured, false)).toEqual({
      inherited: true,
      excluded: true,
      tracked: false,
    });
  });

  test("typing a configured URL into an excluded tab tracks it again", () => {
    const excluded = { inherited: false, excluded: true, tracked: false };
    expect(transitionTabState(excluded, "https://example.com", configured, true)).toEqual({
      inherited: false,
      excluded: false,
      tracked: true,
    });
  });

  test("typing a non-tracked URL into an excluded tab keeps it excluded", () => {
    const excluded = { inherited: true, excluded: true, tracked: false };
    expect(transitionTabState(excluded, "https://another.test", configured, true)).toEqual({
      inherited: false,
      excluded: true,
      tracked: false,
    });
  });

  test("a manually tracked tab behaves like an inherited one", () => {
    const manual = trackTabManually();
    expect(manual.tracked).toBe(true);
    expect(transitionTabState(manual, "https://another.test", configured, false).tracked).toBe(
      true,
    );
    expect(transitionTabState(manual, "https://another.test", configured, true).tracked).toBe(
      false,
    );
    expect(setTabExcluded(manual, "https://another.test", configured, true).tracked).toBe(false);
  });

  test("re-including a tab restores direct and inherited tracking", () => {
    const excluded = { inherited: true, excluded: true, tracked: false };
    expect(setTabExcluded(excluded, "https://elsewhere.test", configured, false).tracked).toBe(
      true,
    );
  });
});

describe("overlay mode", () => {
  test("block-everything mode covers every tab", () => {
    expect(
      overlayMode(
        { blockAll: true, blockTracked: false, blocked: false, checkpointReached: false },
        false,
      ),
    ).toBe("block-all");
    expect(
      overlayMode(
        { blockAll: true, blockTracked: false, blocked: true, checkpointReached: false },
        true,
      ),
    ).toBe("block-all");
  });

  test("block-tracked mode covers tracked tabs regardless of remaining time", () => {
    expect(
      overlayMode(
        { blockAll: false, blockTracked: true, blocked: false, checkpointReached: false },
        true,
      ),
    ).toBe("block-tracked");
    expect(
      overlayMode(
        { blockAll: false, blockTracked: true, blocked: true, checkpointReached: false },
        true,
      ),
    ).toBe("block-tracked");
    expect(
      overlayMode(
        { blockAll: false, blockTracked: true, blocked: false, checkpointReached: false },
        false,
      ),
    ).toBeUndefined();
    expect(
      overlayMode(
        { blockAll: true, blockTracked: true, blocked: false, checkpointReached: false },
        false,
      ),
    ).toBe("block-all");
  });

  test("a reached checkpoint covers tracked tabs, after the limit and block modes", () => {
    const at = { blockAll: false, blockTracked: false, blocked: false, checkpointReached: true };
    expect(overlayMode(at, true)).toBe("checkpoint");
    expect(overlayMode(at, false)).toBeUndefined();
    expect(overlayMode({ ...at, blocked: true }, true)).toBe("limit");
    expect(overlayMode({ ...at, blockTracked: true }, true)).toBe("block-tracked");
    expect(overlayMode({ ...at, blockAll: true }, false)).toBe("block-all");
  });

  test("regular mode only covers tracked tabs past the limit", () => {
    expect(
      overlayMode(
        { blockAll: false, blockTracked: false, blocked: true, checkpointReached: false },
        true,
      ),
    ).toBe("limit");
    expect(
      overlayMode(
        { blockAll: false, blockTracked: false, blocked: true, checkpointReached: false },
        false,
      ),
    ).toBeUndefined();
    expect(
      overlayMode(
        { blockAll: false, blockTracked: false, blocked: false, checkpointReached: false },
        true,
      ),
    ).toBeUndefined();
  });
});
