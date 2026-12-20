/**
 * Behavioral tests: initial entry, the content-chain sweep itself, basic
 * single-item selection (click a version, click its date/label), and the
 * oldest-version content edge cases.
 *
 * See `version-range-shared.ts` for why each spec file runs its own sweep
 * and uses its own recorder.
 */

import type { Page } from '@playwright/test';
import { test, expect } from '../fixtures-extension';
import {
  getRangeState,
  expectRange,
  extractDiffContents,
  extractVersionContents,
  clickListitem,
  clickFrom,
  clickTo,
  clickDateLabel,
  clickDiffFullHistory,
  clickModeToggle,
} from '../helpers-extension';
import {
  createRecorder,
  registerBeforeEachReset,
  registerContentChainSweep,
  expectRangeAndContents,
} from '../version-range-shared';

const recorder = createRecorder();

registerBeforeEachReset();

test('initial entry: first item selected with From/To highlighted', async ({ page }) => {
  const state = await getRangeState(page);
  expect(state.itemCount).toBeGreaterThan(0);
  expect(state.selectedIdx).toBe(0);
  await expectRange(page, 0, 0);
  // Init capture should have populated overrides from the first version's
  // natural start/end.
  expect(state.overrides.start).toMatch(/^\d+$/);
  expect(state.overrides.end).toMatch(/^\d+$/);
});

// This sweep MUST run early — later tests rely on the recorded versions.
// Playwright runs tests within a file in declaration order; we keep this
// second (after the shallowest init-state check) so later content
// assertions have data to compare against.
registerContentChainSweep(recorder);

test('click an unselected version: selects it, From+To land on it', async ({ page, diffResponses }) => {
  await clickListitem(page, 2);
  const state = await getRangeState(page);
  expect(state.selectedIdx).toBe(2);
  await expectRangeAndContents(page, diffResponses, recorder, 2, 2);
});

test('click the date/label captures range and does NOT open rename', async ({ page, diffResponses }) => {
  await clickDateLabel(page, 1);
  const state = await getRangeState(page);
  expect(state.selectedIdx).toBe(1);
  // Rename activation is suppressed: the textarea should not be the focused
  // element. (Rename stays reachable via the three-dots menu.)
  const activeIsTextarea = await page.evaluate(
    () => document.activeElement?.tagName === 'TEXTAREA'
  );
  expect(activeIsTextarea).toBe(false);
  await expectRangeAndContents(page, diffResponses, recorder, 1, 1);
});

test('clicking the oldest version: before content is empty', async ({ page, diffResponses }) => {
  const state = await getRangeState(page);
  const n = state.itemCount;
  expect(n).toBeGreaterThan(0);
  await clickListitem(page, n - 1);
  await expectRange(page, n - 1, n - 1);
  const { before } = await extractDiffContents(page, diffResponses);
  expect(before).toBe('');
});

test('From=oldest, To=second-oldest: before empty, after non-empty', async ({ page, diffResponses }) => {
  const state = await getRangeState(page);
  const n = state.itemCount;
  expect(n).toBeGreaterThan(1);
  await clickFrom(page, n - 1);
  await clickTo(page, n - 2);
  await expectRange(page, n - 1, n - 2);
  const { before, after } = await extractDiffContents(page, diffResponses);
  expect(before).toBe('');
  expect(after.length).toBeGreaterThan(0);
});

// After Versions mode and "Diff full history", Highlight changes is unchecked
// while in Diffs mode, so Docs omits `start` for every version. The next two
// tests check that only the real oldest version is treated as starting at 1.
async function leaveHighlightChangesUnchecked(page: Page): Promise<void> {
  await clickModeToggle(page, 'versions');
  await clickListitem(page, 1);
  await clickDiffFullHistory(page);
}

test('oldest version with Highlight changes unchecked: range starts at 1', async ({ page }) => {
  const n = (await getRangeState(page)).itemCount;
  await leaveHighlightChangesUnchecked(page);
  await clickListitem(page, n - 1);
  await expectRange(page, n - 1, n - 1);
  expect((await getRangeState(page)).overrides.start).toBe('1');
});

test('last loaded row that is not the oldest version: range uses its real start', async ({ page }) => {
  const n = (await getRangeState(page)).itemCount;
  expect(n).toBeGreaterThan(3);
  const target = n - 2;
  await clickListitem(page, target);
  const expected = (await getRangeState(page)).overrides;
  expect(Number(expected.start)).toBeGreaterThan(1);

  await leaveHighlightChangesUnchecked(page);
  // Simulate a partly loaded list. The extension finds rows by role, so this
  // hides the oldest row from it. Removing the row would break Docs' own click
  // handling. The next test's reset rebuilds the list.
  await page.evaluate(() => {
    const items = document.querySelectorAll('[aria-label="Versions"] [role="listitem"]');
    items[items.length - 1].removeAttribute('role');
  });
  await clickListitem(page, target);
  await expectRange(page, target, target);
  expect((await getRangeState(page)).overrides).toEqual(expected);
});

// Docs removes the Highlight changes checkbox while the oldest version is
// selected, so these actions can't use it to refresh the view. Each test checks
// the displayed content as well as the range, to prove the view was refreshed.

test('oldest version already selected: clicking it narrows a wider range to it', async ({ page, diffResponses }) => {
  const n = (await getRangeState(page)).itemCount;
  await clickListitem(page, 1);
  await clickFrom(page, n - 1);
  await expectRange(page, n - 1, 1);

  diffResponses.clear();
  await clickListitem(page, n - 1);
  await expectRange(page, n - 1, n - 1);
  expect((await getRangeState(page)).selectedIdx).toBe(n - 1);
  const { before, after } = await extractDiffContents(page, diffResponses);
  expect(before).toBe('');
  expect(after).toBe(recorder.versions[n - 1].after);
});

test('oldest version selected: switching to Versions and back refreshes the view', async ({ page, diffResponses }) => {
  const n = (await getRangeState(page)).itemCount;
  await clickListitem(page, 1);
  await clickFrom(page, n - 1);

  diffResponses.clear();
  await clickModeToggle(page, 'versions');
  const shown = await extractVersionContents(page, diffResponses, recorder.versionEnds[n - 1]);
  expect(shown.after).toBe(recorder.versions[n - 1].after);
  expect((await getRangeState(page)).selectedIdx).toBe(n - 1);

  diffResponses.clear();
  await clickModeToggle(page, 'diffs');
  await expectRange(page, n - 1, n - 1);
  expect((await getRangeState(page)).selectedIdx).toBe(n - 1);
  const { after } = await extractDiffContents(page, diffResponses);
  expect(after).toBe(recorder.versions[n - 1].after);
});

test('oldest version selected in Versions mode: End here builds a range from it', async ({ page, diffResponses }) => {
  const n = (await getRangeState(page)).itemCount;
  // The row next to the oldest is the one the extension clicks to refresh the
  // view, so test it as well as a row further away.
  for (const target of [1, n - 2]) {
    await clickModeToggle(page, 'versions');
    await clickListitem(page, n - 1);
    diffResponses.clear();
    await clickTo(page, target);
    await expectRange(page, n - 1, target);
    expect((await getRangeState(page)).overrides.start).toBe('1');
    const { before, after } = await extractDiffContents(page, diffResponses);
    expect(before).toBe('');
    expect(after).toBe(recorder.versions[target].after);
  }
});
