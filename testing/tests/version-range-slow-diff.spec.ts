/**
 * Behavioral tests: the extension survives the Docs slow-diff
 * "version-only fallback" bug (issue #2).
 *
 * The no-extension reproduction (testing/tests/no-extension-docs-version-fallback-bug.spec.ts)
 * documents the failure mode: after a single slow `/showrevision` with
 * `start=`, Docs switches to no-`start` URLs and stays that way until
 * "Highlight changes" is toggled.
 *
 * Here we verify the extension's polarity-fix path keeps the displayed
 * diff correct after that fallback:
 *   1. Inject a 5s delay on the next start+ showrevision (triggers the bug).
 *   2. Click a few versions while Docs is sending no-`start` URLs.
 *   3. Each click's displayed diff content should still match the
 *      recorder's per-version contents (no extra rewriting needed).
 *
 * The polarity-fix path runs at most once per click — successful captures
 * clear `drPolarityFixTried`, so each click gets a fresh attempt.
 */

import { test, expect } from '../fixtures-extension';
import {
  clickListitem,
  clickModeToggle,
  extractDiffContents,
  extractVersionContents,
} from '../helpers-extension';
import {
  createRecorder,
  registerBeforeEachReset,
  registerContentChainSweep,
} from '../version-range-shared';
import { armOneShotShowRevisionDelay, finishShowRevisionDelay } from '../network-injection';

const recorder = createRecorder();

registerBeforeEachReset();
registerContentChainSweep(recorder);

test.afterEach(async ({ page }) => {
  await finishShowRevisionDelay(page);
});

test('post-bug clicks still produce correct diff content (single trigger)', async ({ page, diffResponses }) => {
  test.setTimeout(60_000);

  // Trigger the bug by delaying the next start+ showrevision by 5s.
  // The clickListitem call below fires that request — capture completes
  // synchronously at XHR.open (before the delay), so the click "settles"
  // immediately. ~2s later Docs falls back and auto-fires a no-start
  // refetch; the interceptor's rewrite branch reapplies the captured
  // overrides, so display ends up correct anyway.
  await armOneShotShowRevisionDelay(page, 5000);
  await clickListitem(page, 1);
  // Give Docs ~2s to fall back + fire the auto-refetch the rewrite
  // branch handles. We don't observe state directly here — the next
  // click is the real test.
  await page.waitForTimeout(3000);

  // Now click a different version. After the fallback, the click's
  // showrevision arrives with no `start`, the polarity-fix observer
  // toggles Highlight changes, and the resulting start+end refetch
  // completes the capture. waitForCaptureSettled gates on
  // drPendingPolarityFix so this returns only after the cycle finishes.
  await clickListitem(page, 2);

  const c2 = await extractDiffContents(page, diffResponses, 10000);
  expect(c2.after, 'after polarity-fix, item 2 diff should match recorder').toBe(recorder.versions[2].after);
  expect(c2.before).toBe(recorder.versions[3]?.after ?? '');

  // And one more click — verify the polarity-fix path remains usable
  // across multiple clicks, not just the first one after the bug.
  await clickListitem(page, 3);
  const c3 = await extractDiffContents(page, diffResponses, 10000);
  expect(c3.after).toBe(recorder.versions[3].after);
  expect(c3.before).toBe(recorder.versions[4]?.after ?? '');
});

test('mode toggle works after the fallback while in Diffs mode', async ({ page, diffResponses }) => {
  test.setTimeout(60_000);

  // Trigger the bug while still in Diffs mode (the default). The fallback
  // leaves Highlight changes unchecked in Diffs mode, so enterVersionsMode
  // must toggle it whatever its state. Skipping the toggle when the box is
  // already unchecked would fire no request.
  await armOneShotShowRevisionDelay(page, 5000);
  await clickListitem(page, 1);
  await page.waitForTimeout(3000);

  diffResponses.clear();

  // Click Versions. Must produce a showrevision request whose recorded
  // response has no `start` (Versions rewrite strips it regardless of
  // polarity). Pre-fix: the click was a silent no-op.
  await clickModeToggle(page, 'versions');

  // clickModeToggle returns once the request is sent, so poll for the response.
  await expect
    .poll(() => diffResponses.all().filter((e) => e.start === undefined).length, {
      message: 'mode toggle to Versions must fire a start-less showrevision',
    })
    .toBeGreaterThan(0);

  // And toggling back to Diffs after the fallback should also work.
  diffResponses.clear();
  await clickModeToggle(page, 'diffs');
  await expect
    .poll(() => diffResponses.all().filter((e) => e.start !== undefined).length, {
      message: 'mode toggle to Diffs must fire a start+end showrevision',
    })
    .toBeGreaterThan(0);
});

test('Versions mode survives the bug: rewrite always strips start', async ({ page, diffResponses, logs }) => {
  test.setTimeout(60_000);
  // Trigger the bug in Diffs mode. The fallback unchecks Highlight changes,
  // so switching to Versions mode checks it, and Docs then sends `start` for
  // every click. The rewrite must strip it.
  await armOneShotShowRevisionDelay(page, 5000);
  diffResponses.clear();
  await clickListitem(page, 1);
  // Wait for both the fallback response and the delayed one, so that neither
  // is counted below.
  await expect
    .poll(() => diffResponses.all().length, { timeout: 15_000 })
    .toBeGreaterThanOrEqual(2);

  await clickModeToggle(page, 'versions');
  // Skip responses to requests sent before the mode switch.
  diffResponses.clear();
  logs.clear();

  const walk = [2, 3, 1];
  for (const i of walk) {
    await clickListitem(page, i);
    await extractVersionContents(page, diffResponses, recorder.versionEnds[i]);
  }

  const incomingStarts = logs.all().filter((l) => l.includes('incoming URL had start='));
  expect(incomingStarts.length, 'Docs should send start= for each click').toBe(walk.length);
  const offending = diffResponses.all().filter((e) => e.start !== undefined);
  expect(offending, 'all responses while in Versions mode must be start-less').toEqual([]);
});
