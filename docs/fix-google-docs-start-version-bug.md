# Fix for Google Docs missing-`start` bug

Tracked upstream in [issue #2](https://github.com/jshute96/GoogleDocsRangeDiffs/issues/2).

**Status: polarity-fix toggle is the active workaround.** Earlier we shipped an inference/"dance" approach gated behind `drEnableMissingStartWorkaround`; that code has been removed. See "What we removed" below for what we tried and why we replaced it.

## The bug

Google Docs sometimes fires a `showrevision` request without a `start` parameter (e.g., just `?end=81409`).

- Reproduces without the extension; this is a Docs bug.
- Triggered when a `start+end` `showrevision` takes longer than ~2s.
- Sticky within the polarity it leaves the session in.
- With `start` missing, every revision click shows the same stuck single-version content.

### Trigger

- Reproduced in `testing/tests/no-extension-docs-version-fallback-bug.spec.ts`. The test injects a 5s delay around `XMLHttpRequest.send` / `window.fetch` for the next `showrevision` carrying `start=`, simulating a slow diff fetch for one request.
- After the slow request, Docs auto-fires a follow-up `showrevision` *without* `start=` and renders a single-revision view.
- Docs also unchecks "Highlight changes" when it falls back (observed December 2026). Earlier it left the box checked, which is the inverted polarity described below.

### Polarity model

"Polarity" is the relationship between the Highlight-changes checkbox state and the kind of `showrevision` URL Docs sends.

- **Normal polarity**: checkbox checked → `start+end`; unchecked → `end` only.
- **Inverted polarity**: checkbox checked → `end` only; unchecked → `start+end`.

**Observed in December 2026** (on our test doc, with an injected delay): the slow-diff bug still occurs, but the fallback now unchecks the box, so polarity stays normal. Docs sends no `start` until the box is checked again. We don't know when this changed or whether it applies to all accounts.

**Earlier Docs:** the fallback left the box checked and inverted the polarity.

- Toggling the checkbox moved along the current polarity's mapping without changing it.
- Reloading the tab, or closing and reopening Version History, reset polarity to normal. A second slow diff also flipped it back.

The workaround doesn't depend on which one applies: in both cases, one toggle produces a `start+end` URL.

## The fix: polarity-fix toggle

Single mechanism for the entire bug, including session start in inverted polarity.

- **Interceptor** (`src/background-injected.ts`): if `origStart` is missing while `drCaptureMode` is set, set `drPendingPolarityFix='1'` and bail out of the rewrite without consuming capture.
- **Content script** (`src/content-revisions.ts`): a `MutationObserver` on `data-dr-pending-polarity-fix` fires `runPolarityFixIfFlagged`, which clicks "Highlight changes" once and arms `drToggleRefetchPending`.
- **Docs auto-refires `showrevision`** ~300ms later. Under both polarities, exactly one checkbox state produces `start+end` URLs, so a single toggle surfaces a usable read.
- **Follow-up XHR re-enters the capture branch** with `drCaptureMode` and `.dr-pending-capture` still set; capture completes against `origStart, origEnd`.

### Bounded retry

- `drPolarityFixTried` is set with the polarity-fix request and cleared on the next successful capture.
- If the toggle's refetch *also* arrives without `start`, the second pass clears capture state and falls through.
- The displayed result may be wrong in that pathological case, but the page doesn't loop.

### Oldest version

Docs also omits `start` for the oldest version, because nothing older exists to diff against. The toggle can't help there:

- Docs removes the "Highlight changes" checkbox while the oldest version is selected, so there is nothing to toggle.
- The checkbox is still present at `XHR.open()` and is removed just after, so the interceptor can't use its absence as a signal.

So the interceptor assumes first, and the content script checks:

1. If `start` is missing and the selected version is the last row (`isLastVersionSelected`), the interceptor captures with `start=1` and sets `drOldestAssumed`.
2. 50ms later, `verifyOldestAssumption` looks for the checkbox. If it is gone, the version is the oldest and the capture stands.
3. If the checkbox is still there, the row is only the last one loaded so far, since long lists load more rows on scroll. The content script restores the previous range and redoes the capture with a polarity-fix toggle.

Step 3 can happen whenever "Highlight changes" is unchecked in Diffs mode:

- After a slow-diff fallback.
- After "Diff full history" is used from Versions mode.
- After switching from Versions to Diffs with the oldest version selected, since there is no checkbox to toggle.

**Refreshing the view while the oldest version is selected:** the checkbox toggle isn't available, so `refetchByReselecting` clicks the next-newer row and then the oldest row again. `captureForSelected`, `enterVersionsMode` and `enterDiffsMode` use it when the checkbox is missing. A list with only one version has no other row to click, so its view isn't refreshed.

### Versions mode rewrite

In Versions mode the rewrite branch always strips `start`, regardless of overrides. Polarity inversion can leave Docs producing `start+end` URLs while we're in Versions mode (checkbox unchecked + inverted polarity = diff URLs); the strip keeps the displayed content consistent with the user's selected mode.

### Hidden Highlight-changes checkbox

The Diffs|Versions toggle is the user-facing control; Docs' "Highlight changes" checkbox is now an internal lever we toggle programmatically. The content script hides the checkbox + label via a `dr-hidden-highlight-changes` wrapper class so the user only sees one control. `HTMLInputElement.click()` still toggles `checked` on a hidden input, so the polarity-fix and mode-entry paths work unchanged.

### Checkbox-driven paths are polarity-agnostic

Any code path that drives a refetch via the Highlight-changes checkbox must avoid branching on `checkbox.checked` to decide *whether* or *how many times* to toggle. The relationship between checkbox state and URL form inverts under polarity flip, so any such branch silently misbehaves after the flip.

Affected paths:

- `enterVersionsMode` / `enterDiffsMode`: always click the checkbox once when the user picks the opposite mode (no `checked`-state gate), except with the oldest version selected (see "Oldest version"). `setMode` already early-returns when the requested mode equals the current mode, so a single toggle always corresponds to a real transition.
- `handleFullHistoryClick`: when the newest item is already selected, toggle the checkbox twice (Docs would no-op a click on the selected item). Two clicks restore checkbox state and fire two refetches that both get rewritten to 1:maxRev. When the newest item is not selected, click it directly — no checkbox involvement.

Why this is sufficient:

- Toggling once always swaps URL behavior under the current polarity (checked↔start+end vs end-only flips on every click, regardless of which polarity is active).
- The Versions-mode rewrite branch strips `start` regardless of what URL Docs produces; the Diffs-mode branch applies any overrides. The displayed content lands consistent with the selected mode under either polarity.

## Coverage

- `testing/tests/no-extension-docs-version-fallback-bug.spec.ts` reproduces the bug, its stickiness and the one-toggle recovery without the extension, using `armOneShotShowRevisionDelay` to make one diff fetch slow.
- `testing/tests/version-range-slow-diff.spec.ts` triggers the same bug under the extension and asserts that subsequent click-driven captures recover via the polarity-fix path, plus that Versions mode keeps stripping `start` after the fallback.
- `testing/tests/version-range-basic.spec.ts` covers the oldest version: selecting it, acting on it while it is already selected, and a last loaded row that isn't the oldest.

## What we removed

Earlier the extension carried an inference/"dance" workaround (paths A/B/C) that tried to compute the missing `start` locally instead of asking Docs for it. The code path was retired in favor of the polarity-fix toggle. Concept summary:

- Each version corresponds to a chronologically adjacent range `[start_N, end_N]`, so `start_N = end_{N+1} + 1`. Docs still sends `end` reliably.
- **Path A**: target is the oldest listitem → `start = 1`.
- **Path B**: next-older listitem already has a cached `end` → `start = cachedEnd + 1`.
- **Path C** ("the dance"): no cached neighbor — interceptor stashes state, programmatically clicks the next-older listitem (with `drSuppressCapture` so it just populates the cache), then re-clicks the target. The re-click's interceptor pass takes path B with the now-cached neighbor end.

Why we removed it:

- Three paths + a stash protocol + an extra `MutationObserver` handshake — substantially more state than the polarity-fix toggle.
- Path C dispatched two extra showrevisions per missed click and could flash the neighbor's diff briefly.
- Required maintaining a per-listitem `drNaturalEnd` cache invariant across dropdown switches, expand/collapse re-renders, and dance neighbor clicks. (We still cache `drNaturalStart` / `drNaturalEnd` on listitems for `captureForSelected` — that's a different need and survives.)
- Required a simulation flag (`drSimulateMissingStart`) for testing because the path was off by default; the polarity-fix path is on always and is testable directly via the real-bug reproduction.

The dance code is preserved in git history at the commit before its removal.

## What we learned

- **The bug is a recoverable state, not a permanent break.** (This describes Docs before it began unchecking the box; see "Polarity model".) The earlier mental model was "Docs forgets how to send `start`; we have to compute it ourselves." The actual model is simpler: there's a single internal flag that XORs with the checkbox state, and toggling the checkbox always lets us reach a state where Docs sends `start`.
- **The `Highlight changes` checkbox is the steering wheel.** We treat our `Diffs|Versions` toggle as the user-facing control and manipulate Highlight changes ourselves to get the kind of read we need. The checkbox is hidden from the user (see "Hidden Highlight-changes checkbox" above) so polarity-fix toggles happen invisibly.
- **The reproduction matters more than the workaround.** Once we could trigger the bug deterministically (delay injection on the next `start+` showrevision), the polarity model fell out of the data, and the workaround design followed from the model. The previous workaround was reverse-engineered from symptoms without a reliable trigger; that's why it was more elaborate than necessary.
- **Cache one thing well, not many things.** `drNaturalStart`/`drNaturalEnd` on listitems is still useful for `captureForSelected` (clicking the already-selected version), but the elaborate cache-lifetime/invalidation rules the dance demanded are gone.
