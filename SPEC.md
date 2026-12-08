# Jukugo — design & algorithm spec

This document describes how the app works internally. For install/deploy
instructions see `README.md`. The implementation is a single vanilla-JS file
(`app.js`) with no build step; this spec is the source of truth for behavior.

## 1. Overview

Jukugo teaches common Japanese vocabulary. Each word walks a **single linear
path**: you first learn to **read** it, and only after mastering reading do you
learn to **write** it. There are two card views (Read / Write) over one shared
per-word state.

## 2. Word states (the linear path)

Every word is in exactly one state (or `none`). The order is:

```
none → r_learning → r_learned → r_mastered → w_learning → w_learned → w_mastered
```

- `r_*` = reading phase, `w_*` = writing phase.
- A word becomes a **writing candidate** when it reaches `r_mastered`.
- State is stored once per word in a shared `states` map; the two phase "balls"
  (`recognition`, `production`) are just views/derivations over that map.

## 3. Grading

Each card is graded with one of three buttons. A single grade moves the word:

| Button        | Effect                                             |
|---------------|----------------------------------------------------|
| **Know it**   | → `*_mastered`                                     |
| **Pretty good** | → `*_learned`                                    |
| **Not yet**   | stays / returns to `*_learning`                    |

`*` is the current phase (`r_` in Read view, `w_` in Write view). Each grade
stamps the word's `lastQuiz` with the current time.

## 4. The learning pool

The **learning pool** for a phase = the words currently in `*_learning` **that
have actually been quizzed at least once**. There is no pre-filled buffer of
unquizzed words: a word enters the pool only at the moment it is first presented.

- `learningSpeed` (Settings, 1 slow .. 10 fast, default **3**) sets a single active-load
  cap used for **both** phases: `poolTarget = learningSpeed * 10` (10..100). The cap
  counts (`Ball.acquiredCount`): the whole
  **learning** bucket, the whole **"ask tomorrow"** bucket, plus the **smoothed
  daily quota** of the **weekly** and **mastered** buckets (`weeklyDailyLimit` /
  `masteredDailyLimit`). Using the per-day quota — not just what is due this instant —
  means a large backlog building up over the next ~4 weeks reserves capacity *today*
  and throttles new-word intake smoothly, avoiding bursts of new words followed by a
  wall of reviews. "Ask next week" (deferred) words don't count. New
  words are introduced only while this combined count is below the cap.
- **Lowering the cap** never drops words already started — it only pauses the
  intake of new words until the combined count falls back below the cap.

## 5. Rounds

The game runs endless **rounds**. Each round = **2 retention + 1 acquisition**
(presented one card at a time).

### Retention (×2)
- Drawn only from the current phase's `learned` set (not `mastered`).
- Skips any word quizzed within the last **24 h** (cooldown) so freshly-learned
  words aren't re-asked immediately. Early on there may be 0–1 available.

### Acquisition (×1) — `chooseAcquire()`
A learning word is **"due"** once it hasn't been seen for at least the spacing
gap (`ACQUIRE_GAP_MS`, fixed at **30 min**). Priority:

1. **Re-drill the most-overdue due learning word** — before introducing anything
   new. (The seed 一 counts as due immediately on first run.)
2. **Else, if below the cap** (learning + "ask tomorrow" + smoothed daily quota of
   weekly + mastered, see `acquiredCount`)**, introduce a NEW word.**
   - Reading: chosen by the priority picker (§6); enters `r_learning` immediately.
   - Writing: the next writing candidate (oldest-mastered `r_mastered` word),
     presented as a `new word` but left in `r_mastered` until its first write grade.
3. **Else (pool full, nothing due), show nothing** from this bucket. The due
   count keeps a 15-min lookahead so it warns just before words land.

### Daily smoothing of the monthly & weekly buckets
To avoid big day-to-day spikes, the **monthly (mastered)** and **weekly** buckets
are rate-limited per local day; the overflow rolls to following days:
- **Mastered refresher:** the plateau period is phase-specific — **writing cycles
  monthly** (`MASTERED_DAYS` = 28) and **reading cycles weekly**
  (`READ_MASTERED_DAYS` = 7), see `masteredDays(ball)`. A word is due `period` days
  after its last review (or at its explicit `dueAt` override). The daily cap spreads
  the words due within that period over its quiz days:
  `ceil(count / ((period/7) * div))` — so writing = `ceil(count / (4 * div))`,
  reading = `ceil(count / div)`, where `div` is the session divider (below).
  The due count (`masteredDueNow`) and the picker (`pickMastered`) share the same
  `masteredDueAt` calculation, so a word shown as due is always eligible to be quizzed.
- **Weekly (writing only):** daily cap = `ceil(bucketSize / div)`.

### Session-automated divider (replaces the old "quizz days per week" setting)
The smoothing divider `div` is no longer a user setting; it is driven per mode,
per local day (stored in `dailyQuiz.dr`/`dw` = divider, `pr`/`pw` = phase 0/1). A
smaller `div` gives bigger per-day review caps but less new-word room (the review
quota is reserved against the pool cap in `acquiredCount`); a bigger `div` does the
opposite. The curve:
- **Start of day → `div = 3`** (`SESSION_DIVIDER_START`): a moderate load with modest
  new-word intake. New words interleave as usual, throttled by `div`.
- When the round empties and a Continue could still surface more today
  (`continuePossible`), a pop-up offers **"I am done for now"** (pauses the mode until
  re-entered) or **"Continue quizzing"**.
- **Descending Continues step the divider down one at a time (3 → 2 → 1)** to drain
  the due backlog gradually; new-word intake is choked while draining. `div = 1` is
  literal, so write-mastered keeps its ÷4 factor (`reviewsAtContinue` reflects this).
  If no due remains to drain, it switches straight to climbing.
- **Later Continues climb `div` toward `SESSION_DIVIDER_MAX` = 7** (`climbTarget`): the
  smallest step whose new-word room (`newRoom = poolTarget − acquiredCount(div)`)
  increases by `≥ NEW_WORDS_PER_STEP` (5) over the current divider; if no step frees 5
  (large backlog), it jumps straight to 7 (best effort) and serves whatever fits.
- When nothing more can be surfaced, it's "all caught up" and Continue is no longer
  offered. The divider and phase reset at the first interaction of each new local day.
- `dailyQuiz` (persisted, reset at the first interaction of a new local day)
  tracks how many words from each smoothed bucket were quizzed today; the round
  machinery stops offering that bucket once the cap is reached. The HUD due number
  shows today's scheduled share (due now, capped by the remaining quota), not the
  full deferred backlog.

So new words appear only while no learning word is due and you're under the cap;
struggling words (graded "Not yet") reliably return one spacing-gap after they
were last seen. (Note: words graded "Pretty good" leave the learning pool into
`learned` and are then governed by the 24 h retention cooldown, not this gap.)

A word shown for the very first time **in the current phase** is flagged
**`new word`** and shows a badge on the card:
- Reading: a word that has never been graded (`lastQuiz <= 0`).
- Writing: a word still in `r_mastered` — i.e. being quizzed in writing for the
  first time. A read-mastered candidate is presented as a new write card but stays
  in `r_mastered` until it is actually graded; only that first write grade moves it
  into the writing path (`w_learning`/`w_learned`/… per the grade). So an unanswered
  candidate never inflates the write pool or the intake gate.

## 6. New-word priority (reading) — `pickNextWord()`

New reading words are pulled from the `none` pool within unlocked levels using a
kanji-connectivity + frequency priority (A > B > C):

- **Phase A** — consolidate a **common** word (rank ≤ `RARE_RANK` 30000) that
  introduces **no new kanji**.
- **Phase B** — introduce **one new kanji** (prefer fewer new kanji, earlier
  kanji in app order, more connections to known kanji).
- **Phase C** — consolidate a **rare** word (no new kanji), deferred until A/B
  are exhausted in the unlocked set.

Kanji already present in the learning pool count as "not new", so rare
repeated-kanji words aren't treated as fresh introductions.

## 7. Level unlocking — `maybeUnlock()`

Reading has curriculum levels (from the data). A level unlocks when either
~80% of its words are in the ball, or the "common pool" for the unlocked levels
is exhausted (rare Phase-C words don't block progression). Writing has no
separate levels; it follows reading mastery.

## 8. Counts & progress

- **HUD** shows five per-stage counts (right-to-left): read learning / read
  learned / read mastered / write learned / write mastered. "read mastered"
  visually folds in `w_learning` (mastered for reading, pending writing).
- **Progress/Settings view** (the Settings tab) scrolls as one column: a
  "Number of words at each stage now" label, then the per-stage numbers (the HUD
  is moved into the scroll area here so it scrolls away with the rest), a
  multi-line daily-cumulative chart (one colored line per stage; no separate
  legend — each stage's name shows under its number), a "Kanjis in use now:" row
  (count big + gold), then Settings. The "kanji in use" count is `kanjiInUse()`:
  distinct kanji across every started word that has been quizzed at least once
  (unquizzed capacity words in the learning pool are excluded, matching the
  new/learning counts).
- `recordDailyStages()` writes an end-of-day snapshot of every stage count to
  `progress.dailyStages[YYYY-MM-DD]` on each grade (last write of the day wins).

## 9. Settings

- **Learning speed** — 1 (slow) to 10 (fast); sets the single pool cap `speed × 10`
  shared by reading and writing (§4).
- **Repeat a learning word after (hours)** — the minimum spacing before a
  learning word is shown again / the "due" threshold (§5), 1–48 h, default 3.
- **Show Finnish (FI)** — toggle Finnish glosses.
- **OpenAI key / model** — for the "Get example sentence" button (§12).

Long translation lists are collapsed after 3 senses behind a "+N more" toggle.

## 10. Persistence

Everything is stored in `localStorage` under `jukugo.v1` (schema v3; the pre-rename
`ballGame.v1` key is read once and migrated automatically):

```jsonc
{
  "schemaVersion": 3,
  "activeMode": "recognition",
  "states": { "123": "r_learned", ... },
  "lastQuizzedAt": { "123": 1699999999999, ... },
  "dueAt": { "456": 1702000000000, ... },
  "dailyQuiz": { "date": "2026-08-03", "rm": 2, "wm": 4, "ww": 6 },
  "unlockedLevel": 3,
  "progress": { "dailyStages": { "2026-08-03": { "rl":8,"rd":20,"rm":40,"wd":12,"wm":5 } } },
  "settings": { "showFinnish": true, "learningSpeed": 3 }
}
```

- `lastQuizzedAt` is the acquisition/review ordering key. For a word introduced
  into a pool it is (re)set to the presentation time; `0`/absent means
  "not yet quizzed"; the reading seed (一) uses `-1` to sort first.
- Old saves migrate: the per-phase `poolTarget`/`poolTargetRead`/`poolTargetWrite`
  caps are dropped in favour of `learningSpeed` (reset to default 3);
  the obsolete `acquireGapHours` and `quizDaysPerWeek` settings are dropped (spacing
  gap is fixed at 30 min; the smoothing divider is now session-automated). Saved
  `dailyQuiz` blobs without `dr`/`dw`/`br`/`bw` are backfilled on load.
- On boot the app requests `navigator.storage.persist()` to reduce eviction.

## 11. Backup & restore

Because progress lives only in the browser, Settings offers **Export backup**
(downloads a JSON file bundling the `jukugo.v1` blob + cached example
sentences) and **Restore backup** (validates and replaces local progress, then
reloads). Restore opens the Downloads folder where the File System Access API is
available (desktop Chromium); elsewhere it uses the standard file picker.

## 12. Example sentences (OpenAI)

The Read card offers "Get example sentence": a direct browser call to the OpenAI
Chat Completions API using the per-device key (from Settings, or a built-in key
in `config.js` if present). Responses are validated (complete furigana coverage)
and cached in `localStorage` (`jukugo.examples.v1`) keyed by surface+reading,
so a word's sentence is instant and available offline after first fetch.

## 13. Offline / PWA

`sw.js` is a service worker that precaches the app shell (`index.html`,
`app.js`, `data.js`, `styles.css`, `config.js`, manifest, icon) for full offline
use. Strategy: cache-first for same-origin assets, network fallback to the
cached shell for navigations; cross-origin (OpenAI) requests are never
intercepted or cached. Bump the `CACHE` version string in `sw.js` on every
release so clients refresh; `index.html` auto-reloads once when a new worker
takes control.
