/* Jukugo - offline Japanese vocabulary game (see SPEC.md).
 * One linear path per word: r_learning -> r_learned -> r_mastered ->
 * w_learning -> w_learned -> w_mastered. A single shared state map is the source
 * of truth; two "Ball" views (reading/writing) derive per-phase sets and kanji
 * connectivity. Rounds quiz one word per bucket (see buildRound); localStorage
 * persistence.
 * Vanilla JS, classic script (works from file:// on Android Chrome). */
(function () {
  "use strict";

  var VERSION = "2026-12-08.4";   // bump on each change; shown in UI + console
  var D = window.__JUKUGO_DATA__;
  if (!D) { document.body.innerHTML = "<p style='padding:2rem'>data.js failed to load.</p>"; return; }

  var WORDS = D.words;                 // [{s,r,e,f,k,c,l}]
  var KORDER = D.kanjiOrder;           // {kanji: app_order}
  var SEED = D.seed;                   // index of 一/いち
  var N = WORDS.length;
  var NON_JOYO = 100000;
  var INF = Infinity;
  // Learning speed (settings.learningSpeed, 1 slow .. 10 fast, default 3) sets the
  // learning-pool cap: how many words can be on your plate at once = speed * 10
  // (10,20,...,100). The same cap applies to both reading and writing. The gate
  // counts every bucket that is due right now — the learning bucket, the "ask
  // tomorrow" bucket, plus any "ask next week" and mastered words currently due
  // (see Ball.acquiredCount). New words are introduced only while that combined
  // count is below this cap.
  var SPEED_DEFAULT = 3, SPEED_MIN = 1, SPEED_MAX = 10;
  function learningSpeed() {
    var n = settings.learningSpeed | 0;
    if (!n) n = SPEED_DEFAULT;
    return Math.max(SPEED_MIN, Math.min(SPEED_MAX, n));
  }
  function poolTarget(reading) { return learningSpeed() * 10; }   // same cap for both phases
  // Session-automated smoothing divider (replaces the old "quizz days per week"
  // setting). The daily smoothing caps spread each bucket over this divider: the
  // weekly bucket over `div` days, the monthly (mastered) bucket over (period/7)*div
  // days. A SMALLER divider = bigger per-day review caps but less new-word room
  // (the review quota eats the pool cap in acquiredCount); a BIGGER divider = the
  // opposite. The divider is NOT a setting; it is driven per mode within the day
  // (see doContinue / continuePossible):
  //   - starts at SESSION_DIVIDER_START (3): a moderate load, modest new-word intake;
  //   - first "Continue" drops it to SESSION_DIVIDER_CLEAR (1) to drain the due
  //     backlog (new-word intake is choked while draining);
  //   - each later "Continue" climbs the divider toward SESSION_DIVIDER_MAX (7) by
  //     the smallest step that frees >= NEW_WORDS_PER_STEP more new-word slots, so
  //     new words come in controlled chunks.
  // Per-mode state lives in dailyQuiz: dr/dw = divider, pr/pw = phase (0 = start,
  // 1 = has continued: draining/climbing). Reset to 3 / 0 each local day.
  var SESSION_DIVIDER_START = 3;
  var SESSION_DIVIDER_CLEAR = 1;
  var SESSION_DIVIDER_MAX = 7;
  var NEW_WORDS_PER_STEP = 5;
  function divOf(ball) { return dailyQuiz[ball.reading ? "dr" : "dw"] || SESSION_DIVIDER_START; }
  function phaseOf(ball) { return dailyQuiz[ball.reading ? "pr" : "pw"] | 0; }
  // Minimum spacing before a learning word is shown again: a word not seen for
  // this long is "due" and reviewed before any new word. Fixed at 30 minutes.
  // When nothing is due and the pool is full, no learning word is shown.
  var ACQUIRE_GAP_MS = 30 * 60 * 1000;
  var DUE_SOON_MS = 15 * 60 * 1000;    // lookahead: count learning words becoming due within 15 min
  var MAX_LEVEL = 8;   // recomputed from data below
  // The "next day / next week / next month" buckets are scheduled by calendar
  // date, not by the exact clock time: a word graded at any time today is due at
  // local midnight after the given number of days, so everything due today shows
  // up first thing in the morning (see dueDay / dayStart helpers).
  var RETENTION_DAYS = 1;          // "ask next day": due the next calendar day
  var WEEK_DAYS = 7;               // "ask next week"
  var MASTERED_DAYS = 28;          // write mastered refresher: ~4 weeks (monthly)
  var READ_MASTERED_DAYS = 7;      // read mastered refresher: 1 week
  var MASTERED_REPEAT_DAYS = 56;   // re-confirmed mastered word: ~2 months
  // Mastered refresher period for a phase: reading plateau cycles weekly, writing
  // plateau cycles monthly.
  function masteredDays(ball) { return ball.reading ? READ_MASTERED_DAYS : MASTERED_DAYS; }
  // Words with BCCWJ rank worse than this (or unranked) are "rare": they are
  // deferred in selection (§8 Phase C) until all common words of the currently
  // unlocked kanji are done, so rare idioms don't appear early. [decision]
  var RARE_RANK = 30000;

  // Cards hidden from learners (beginner-facing cleanup): secondary single-kanji
  // ON-readings whose basic KUN card is kept (the ON reading still shows up inside
  // compounds), redundant grammar-variant spellings, duplicate-spelling second
  // readings, and a couple of redundant number+counter words. Keyed by
  // surface\u0001reading. Hidden words are never introduced as new and are excluded
  // from counts/retention; array indices are left untouched so saved progress
  // needs no migration. (Number/date compounds are hidden by pattern below.)
  var EXCLUDE = new Set([
    "\u4e0a\u0001\u3058\u3087\u3046", "\u4e00\u0001\u3072\u3068", "\u4e0b\u0001\u3082\u3068",
    "\u4e2d\u0001\u3061\u3085\u3046", "\u529b\u0001\u308a\u3087\u304f", "\u65e5\u0001\u306b\u3061",
    "\u5b66\u0001\u304c\u304f", "\u5927\u0001\u3060\u3044", "\u5c0f\u0001\u3057\u3087\u3046",
    "\u5927\u304d\u306a\u0001\u304a\u304a\u304d\u306a", "\u5c0f\u3055\u306a\u0001\u3061\u3044\u3055\u306a",
    "\u4e00\u65e5\u0001\u3064\u3044\u305f\u3061", "\u5927\u304d\u3055\u0001\u304a\u304a\u304d\u3055",
    "\u91d1\u0001\u304d\u3093", "\u4eba\u0001\u306b\u3093", "\u5e74\u0001\u306d\u3093",
    // bucket 2: duplicate single-kanji readings (keep one per kanji; the useful
    // distinct on-yomi \u6642/\u3058, \u5206/\u3075\u3093, \u65b9/\u307b\u3046 are deliberately kept).
    "\u9593\u0001\u307e", "\u9593\u0001\u304b\u3093", "\u5f8c\u0001\u3054", "\u524d\u0001\u305c\u3093",
    "\u98a8\u0001\u3075\u3046", "\u6570\u0001\u3059\u3046", "\u5e97\u0001\u3066\u3093",
    // redundant number+counter words (2\u4eba \u3075\u305f\u308a and 1\u5e74 are kept)
    "\u4e09\u4eba\u0001\u3055\u3093\u306b\u3093", "\u4e09\u5e74\u0001\u3055\u3093\u306d\u3093",
    // X\u3059\u308b / X\u3057\u3066 pairs: keep the more frequent form, hide the rarer one \u2014
    // but only when they're the same word (verb vs adverbial form). \u6c7a\u3059\u308b (to
    // decide) / \u6c7a\u3057\u3066 (never) differ clearly in meaning, so both are kept.
    "\u5bfe\u3057\u3066\u0001\u305f\u3044\u3057\u3066",          // keep \u5bfe\u3059\u308b
    "\u306b\u5bfe\u3057\u3066\u0001\u306b\u305f\u3044\u3057\u3066",      // keep \u306b\u5bfe\u3059\u308b
    "\u969b\u3057\u3066\u0001\u3055\u3044\u3057\u3066",          // keep \u969b\u3059\u308b
    "\u4ecb\u3057\u3066\u0001\u304b\u3044\u3057\u3066"           // keep \u4ecb\u3059\u308b
  ]);

  // Level overrides (bucket 3): push a few too-early words to a later stage rather
  // than hiding them. \u751f\u305a\u308b is a literary duplicate of \u751f\u3058\u308b \u2014 defer past the
  // beginner stages (level > 3). Keyed by surface\u0001reading -> level.
  var LEVEL_OVERRIDE = { "\u751f\u305a\u308b\u0001\u3057\u3087\u3046\u305a\u308b": 4 };

  // Bucket 1: hide transparent number/date compounds (they flood early levels).
  // Hidden: <n>\u6708 months, multi-kanji-number <n>\u65e5 dates (e.g. \u5341\u4e94\u65e5), and pure
  // multi-digit numbers (e.g. \u5341\u4e00). Kept: single digits, \u767e/\u5343/\u4e07, native
  // counters \u4e00\u3064/\u4e8c\u3064/\u4e09\u3064, small irregular dates \u4e09\u65e5/\u4e94\u65e5/\u516b\u65e5, and lexical
  // number words (\u4e00\u756a, \u4e00\u65b9, \u4e00\u4f53, \u4e00\u751f, \u2026).
  var NUMK = "\u4e00\u4e8c\u4e09\u56db\u4e94\u516d\u4e03\u516b\u4e5d\u5341\u767e\u5343\u4e07";
  function allNum(s) { for (var i = 0; i < s.length; i++) { if (NUMK.indexOf(s[i]) < 0) return false; } return s.length > 0; }
  function isNumberClutter(s) {
    if (/^[\u4e00\u4e8c\u4e09\u56db\u4e94\u516d\u4e03\u516b\u4e5d\u5341\u767e\u5343\u4e07]+\u6708$/.test(s)) return true;   // months
    var dm = s.match(/^([\u4e00\u4e8c\u4e09\u56db\u4e94\u516d\u4e03\u516b\u4e5d\u5341\u767e\u5343\u4e07]+)\u65e5$/);   // <n>\u65e5 dates
    if (dm && Array.from(dm[1]).length >= 2) return true;                    // only multi-kanji numbers
    if (allNum(s) && Array.from(s).length >= 2) return true;                 // pure multi-digit numbers
    return false;
  }

  // --- per-word derived fields + level histogram ---------------------------
  var levelCount = {};                 // level -> count (excludes hidden cards)
  for (var i = 0; i < N; i++) {
    var w = WORDS[i];
    var wkey = w.s + "\u0001" + w.r;
    if (LEVEL_OVERRIDE.hasOwnProperty(wkey)) w.l = LEVEL_OVERRIDE[wkey];
    w._k = Array.from(w.s ? w.k : "");           // kanji as array (cache)
    w._rank = (w.c == null) ? INF : w.c;         // unranked -> Infinity
    w._klen = w.s.length;
    w._excluded = EXCLUDE.has(wkey) || isNumberClutter(w.s);
    if (!w._excluded) levelCount[w.l] = (levelCount[w.l] || 0) + 1;
    if (w.l > MAX_LEVEL) MAX_LEVEL = w.l;
  }
  function appKey(kc) { return KORDER.hasOwnProperty(kc) ? KORDER[kc] : NON_JOYO; }

  // ------------------------------------------------------------------ engine
  // Every word follows ONE linear path (SPEC.md §7):
  //   r_learning -> r_learned -> r_mastered -> w_learning -> w_learned -> w_mastered
  // (reading acquisition/review/mastery, then the same for writing). There is a
  // single shared `states` map (the source of truth) plus a shared `lastQuiz`
  // map. A Ball is just a phase VIEW over that state: the "reading" view drives
  // recognition, the "writing" view drives production. This keeps storage to one
  // state per word and means writing needs no kanji-introduction machinery of
  // its own — its candidates are simply the words already mastered in reading.
  var R_LEARNING = "r_learning", R_LEARNED = "r_learned", R_MASTERED = "r_mastered";
  var W_LEARNING = "w_learning", W_LEARNED = "w_learned", W_MASTERED = "w_mastered";
  var states = new Map();   // idx -> one of the six states above (source of truth)
  var lastQuiz = new Map(); // idx -> lastQuizzedAt ms (a word is active in one phase)
  var dueAt = new Map();    // idx -> explicit next-due ms (overrides the default
                            // cooldown; set by "Ask again next week" for learned
                            // words and by re-confirming a mastered word ~2 months)
  // Daily smoothing counters: how many words from the smoothed buckets have been
  // quizzed today (local date), so the per-day caps for the monthly (mastered)
  // and weekly buckets spread their load evenly instead of spiking. Reset at the
  // first interaction of a new local day (rolloverDaily). Persisted in save().
  //   rm/wm/ww = mastered(read)/mastered(write)/weekly counts quizzed today
  //   dr/dw    = active session divider for reading / writing (3 -> 1 -> ... -> 7)
  //   pr/pw    = session phase for reading / writing (0 = start, 1 = continued)
  var dailyQuiz = { date: "", rm: 0, wm: 0, ww: 0, dr: 3, dw: 3, pr: 0, pw: 0 };

  // A Ball holds the derived, per-phase view (sets + kanji connectivity + size).
  function Ball(phase) {
    this.reading = (phase === "reading");
    this.S = this.reading
      ? { LEARNING: R_LEARNING, LEARNED: R_LEARNED, MASTERED: R_MASTERED }
      : { LEARNING: W_LEARNING, LEARNED: W_LEARNED, MASTERED: W_MASTERED };
    this.learning = new Set();
    this.learned = new Set();
    this.mastered = new Set();
    this.count = new Map();            // kanji -> # ball words containing it
    this.last = lastQuiz;              // shared last-quizzed map
    this.unlocked = 1;                 // reading only; writing inherits the curriculum
    this.ballSize = 0;                 // internal only (drives reading unlock); not shown
  }
  // A word counts as "in the reading ball" (mastered for reading purposes) once
  // it reaches r_mastered, and it STAYS in the ball through every writing state.
  function isReadingBall(st) {
    return st === R_LEARNED || st === R_MASTERED ||
           st === W_LEARNING || st === W_LEARNED || st === W_MASTERED;
  }
  Ball.prototype.incKanji = function (w, d) {
    for (var i = 0; i < w._k.length; i++) {
      var kc = w._k[i]; this.count.set(kc, (this.count.get(kc) || 0) + d);
    }
  };
  // grade transitions (idx currently in this phase's learning pool or ball)
  Ball.prototype.enterBall = function (idx, target) { // target: 'learned'|'mastered'
    var w = WORDS[idx], cur = states.get(idx);
    if (cur === this.S.LEARNING) this.learning.delete(idx);
    if (cur !== this.S.LEARNED && cur !== this.S.MASTERED) { this.incKanji(w, +1); this.ballSize++; }
    this.learned.delete(idx); this.mastered.delete(idx);
    var val = (target === "mastered") ? this.S.MASTERED : this.S.LEARNED;
    states.set(idx, val);
    (target === "mastered" ? this.mastered : this.learned).add(idx);
  };
  Ball.prototype.toLearning = function (idx) {
    var w = WORDS[idx], cur = states.get(idx);
    var wasInBall = (cur === this.S.LEARNED || cur === this.S.MASTERED);
    if (wasInBall) { this.incKanji(w, -1); this.ballSize--; }
    this.learned.delete(idx); this.mastered.delete(idx);
    states.set(idx, this.S.LEARNING); this.learning.add(idx);
  };
  Ball.prototype.addLearning = function (idx) { // enter this phase's learning pool
    states.set(idx, this.S.LEARNING); this.learning.add(idx); lastQuiz.set(idx, 0);
  };
  // Priority pick over the `none` pool within unlocked levels (§8).
  //   Phase A = consolidate a COMMON word (no new kanji, rank <= RARE_RANK)
  //   Phase B = introduce a new kanji
  //   Phase C = consolidate a RARE word (no new kanji, rank > RARE_RANK)
  // Preference A > B > C, so rare words (Phase C) are deferred until all common
  // consolidation and all new-kanji introductions in the unlocked set are done.
  Ball.prototype.pickNextWord = function () {
    var A = null, Akey = null, B = null, Bkey = null, C = null, Ckey = null;
    // kanji already in-flight (in the learning pool) count as "not new", so we
    // don't treat rare repeated-kanji words (e.g. 一一) as fresh introductions.
    var poolKanji = new Set();
    this.learning.forEach(function (li) {
      var kk = WORDS[li]._k; for (var m = 0; m < kk.length; m++) poolKanji.add(kk[m]);
    });
    for (var idx = 0; idx < N; idx++) {
      if (states.has(idx)) continue;          // already started somewhere on the path
      var w = WORDS[idx];
      if (w._excluded) continue;              // hidden card: never introduce as new
      if (w.l > this.unlocked) continue;
      var conn = 0, newk = 0, minIntro = NON_JOYO * 10;
      for (var j = 0; j < w._k.length; j++) {
        var kc = w._k[j], c = this.count.get(kc) || 0;
        if (c >= 2) conn++;
        if (c === 0 && !poolKanji.has(kc)) { newk++; var ak = appKey(kc); if (ak < minIntro) minIntro = ak; }
      }
      if (newk === 0) {
        var consKey = [w._k.length, w._rank, w._klen, -conn, idx];
        if (w._rank <= RARE_RANK) {           // Phase A (common consolidate)
          if (Akey === null || less(consKey, Akey)) { Akey = consKey; A = idx; }
        } else {                              // Phase C (rare consolidate)
          if (Ckey === null || less(consKey, Ckey)) { Ckey = consKey; C = idx; }
        }
      } else {                               // Phase B (introduce new kanji)
        var kb = [newk, w._k.length, minIntro, -conn, w._rank, idx];
        if (Bkey === null || less(kb, Bkey)) { Bkey = kb; B = idx; }
      }
    }
    return A !== null ? A : (B !== null ? B : C);
  };

  Ball.prototype.maybeUnlock = function () {
    while (this.unlocked < MAX_LEVEL) {
      var lvl = this.unlocked, inBall = 0;
      // count ball words at this level
      var self = this;
      var countBall = function (set) { set.forEach(function (i) { if (WORDS[i].l === lvl) inBall++; }); };
      countBall(this.learned); countBall(this.mastered);
      var covered = inBall >= 0.8 * (levelCount[lvl] || 0);
      // "common pool empty" = no un-started word in unlocked levels that is
      // either introducing a new kanji or is a common (non-rare) consolidation.
      // Rare (Phase C) words are ignored here so they don't block progression.
      var commonLeft = false;
      for (var idx = 0; idx < N; idx++) {
        if (states.has(idx)) continue;
        var w = WORDS[idx];
        if (w._excluded) continue;
        if (w.l > this.unlocked) continue;
        if (w._rank <= RARE_RANK) { commonLeft = true; break; }
        for (var j = 0; j < w._k.length; j++) { if ((this.count.get(w._k[j]) || 0) === 0) { commonLeft = true; break; } }
        if (commonLeft) break;
      }
      if (covered) this.unlocked++;
      else if (!commonLeft && this.ballSize > 0) this.unlocked++;
      else break;
    }
  };

  // Writing candidates = words mastered in reading (state r_mastered) that have
  // not yet entered the writing path. Ordered oldest-mastered first (lastQuiz was
  // set to the mastery time when the word reached r_mastered and is untouched
  // until it enters writing).
  Ball.prototype.writingCandidates = function () {
    var cands = [];
    states.forEach(function (st, idx) { if (st === R_MASTERED && !WORDS[idx]._excluded) cands.push(idx); });
    cands.sort(function (a, b) { return (lastQuiz.get(a) || 0) - (lastQuiz.get(b) || 0); });
    return cands;
  };

  Ball.prototype.nextWritingCandidate = function () {
    var c = this.writingCandidates();
    return c.length ? c[0] : null;
  };

  // The active load counted against the pool cap = words that currently need
  // attention: the whole learning bucket, the whole "ask tomorrow" bucket, PLUS
  // today's SMOOTHED daily quota for the weekly and mastered buckets. We use the
  // per-day quota (not just what happens to be due this instant) so a large backlog
  // building up over the next ~4 weeks reserves capacity TODAY and throttles
  // new-word intake smoothly — avoiding bursts of new words followed by a wall of
  // reviews once the backlog comes due.
  // `div` (optional) evaluates the reserved review quota at a hypothetical divider
  // instead of the active one — used to preview new-word room while climbing.
  Ball.prototype.acquiredCount = function (div) {
    var n = this.learning.size;
    this.learned.forEach(function (i) { if (!dueAt.has(i)) n++; });   // "ask tomorrow"
    n += weeklyDailyLimit(this, div);                                 // smoothed weekly quota
    n += masteredDailyLimit(this, div);                               // smoothed mastered quota
    return n;
  };

  // Choose the acquisition-slot word. The learning pool holds ONLY words that
  // have actually been quizzed (no pre-filled buffer). A learning word is "due"
  // once it hasn't been seen for at least the 30-minute gap (ACQUIRE_GAP_MS).
  // Priority:
  //   1) re-drill the most-overdue DUE learning word (before any new word);
  //   2) else, if below the cap, introduce a new word.
  // The cap counts the learning + "ask tomorrow" buckets together (acquiredCount).
  // When at/over the cap and nothing is due, show nothing from this bucket.
  Ball.prototype.chooseAcquire = function () {
    if (this.reading) this.maybeUnlock();
    var target = poolTarget(this.reading), self = this;
    var oldest = null, oldestT = INF;
    this.learning.forEach(function (idx) {
      var t = self.last.get(idx) || 0;
      if (t < oldestT) { oldestT = t; oldest = idx; }
    });
    // 1) a learning word not seen for >= the gap: review it first
    if (oldest != null && (Date.now() - oldestT) >= ACQUIRE_GAP_MS) return oldest;
    // 2) below the cap, and no learning word due: introduce a new word.
    if (this.acquiredCount() < target) {
      if (this.reading) {
        var nw = this.pickNextWord();           // brand-new word: enters r_learning now
        if (nw != null) { this.addLearning(nw); return nw; }
      } else {
        // Writing: present the next read-mastered candidate as a NEW write card, but
        // leave it in r_mastered until it's actually quizzed in writing. It enters
        // the w_learning path only when first graded (see grade()), so an unanswered
        // candidate never inflates the write pool.
        var cand = this.nextWritingCandidate();
        if (cand != null) return cand;
      }
    }
    // 3) at/over the cap (or nothing new) and nothing due: nothing from this bucket
    return null;
  };

  Ball.prototype.rebuildDerived = function () {
    this.learning.clear(); this.learned.clear(); this.mastered.clear();
    this.count.clear(); this.ballSize = 0;
    var self = this;
    states.forEach(function (st, idx) {
      if (WORDS[idx]._excluded) return;       // hidden card: ignore any saved state
      if (self.reading) {
        if (st === R_LEARNING) self.learning.add(idx);
        else if (st === R_LEARNED) { self.learned.add(idx); self.ballSize++; self.incKanji(WORDS[idx], +1); }
        else if (isReadingBall(st) && st !== R_LEARNED) {   // r_mastered or any w_*
          self.mastered.add(idx); self.ballSize++; self.incKanji(WORDS[idx], +1);
        }
      } else {
        if (st === W_LEARNING) self.learning.add(idx);
        else if (st === W_LEARNED) { self.learned.add(idx); self.ballSize++; self.incKanji(WORDS[idx], +1); }
        else if (st === W_MASTERED) { self.mastered.add(idx); self.ballSize++; self.incKanji(WORDS[idx], +1); }
        // r_mastered = writing candidate, not yet in the writing ball
      }
    });
  };

  Ball.prototype.initIfEmpty = function () {
    if (this.reading && this.ballSize === 0 && this.learning.size === 0) {
      this.addLearning(SEED);          // seed 一 first (\u00a78 bootstrap)
      lastQuiz.set(SEED, -1);          // present before all others (as a new word)
    }
    // writing needs no seeding: chooseAcquire pulls read-mastered candidates.
  };

  // A random due word from the "ask next day" bucket: LEARNED words with no
  // week-defer (no dueAt override), due the next calendar day after last seen.
  // Reading only ever has this bucket (the week grade is write-only).
  Ball.prototype.pickAskDay = function (exclude) {
    var pool = [], now = Date.now(), self = this;
    this.learned.forEach(function (i) {
      if (exclude.has(i) || WORDS[i]._excluded || dueAt.has(i)) return;
      if (now >= dueDay(self.last.get(i) || 0, RETENTION_DAYS)) pool.push(i);
    });
    return pool.length ? pool[(Math.random() * pool.length) | 0] : null;
  };

  // A random due word from the "ask next week" bucket: LEARNED words deferred
  // ~1 week via the "Ask again next week" grade (dueAt set), due at that time.
  Ball.prototype.pickAskWeek = function (exclude) {
    var pool = [], now = Date.now();
    this.learned.forEach(function (i) {
      if (exclude.has(i) || WORDS[i]._excluded || !dueAt.has(i)) return;
      if (now >= dayStart(dueAt.get(i))) pool.push(i);
    });
    return pool.length ? pool[(Math.random() * pool.length) | 0] : null;
  };

  // A random MASTERED word that is due for its refresher. Only the ball's top
  // plateau (r_mastered for reading, w_mastered for writing); words that have
  // moved on into the writing path are handled there, not re-quizzed as read-
  // mastered. Default cooldown is 1 week (reading) / ~4 weeks (writing), but a word
  // re-confirmed from the mastered set carries an explicit dueAt (~2 months).
  Ball.prototype.pickMastered = function (exclude) {
    var top = this.S.MASTERED, pool = [], now = Date.now(), self = this;
    this.mastered.forEach(function (i) {
      if (exclude.has(i) || WORDS[i]._excluded) return;
      if (states.get(i) !== top) return;
      // Same due calc as the count/daily-limit (masteredDueAt): reading plateau
      // cycles weekly, writing monthly; an explicit dueAt overrides either.
      if (now >= masteredDueAt(self, i)) pool.push(i);
    });
    if (!pool.length) return null;
    return pool[(Math.random() * pool.length) | 0];
  };

  function less(a, b) { for (var i = 0; i < a.length; i++) { if (a[i] < b[i]) return true; if (a[i] > b[i]) return false; } return false; }
  function ymdOf(t) { var d = new Date(t); return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()); }
  function dayStart(t) { var d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime(); }   // local midnight of t
  // Local midnight of the day that is `days` calendar days after anchor's day.
  function dueDay(anchor, days) { var d = new Date(anchor); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() + days); return d.getTime(); }

  // ---- daily smoothing of the monthly (mastered) and weekly buckets ----------
  // Reset the per-day counters when the local date rolls over.
  function rolloverDaily() {
    var today = ymdOf(Date.now());
    if (dailyQuiz.date !== today) {
      dailyQuiz = { date: today, rm: 0, wm: 0, ww: 0,
                    dr: SESSION_DIVIDER_START, dw: SESSION_DIVIDER_START, pr: 0, pw: 0 };
    }
  }
  // A mastered word's next-due timestamp (explicit dueAt override, else the
  // default ~4-week refresher from its last review).
  function masteredDueAt(ball, i) {
    return dueAt.has(i) ? dayStart(dueAt.get(i)) : dueDay(ball.last.get(i) || 0, masteredDays(ball));
  }
  // Mastered cap: words due within the next refresher period (today .. today+period),
  // spread over the quiz days of that period, using the session divider (7 or 1).
  // Writing: 28-day period => ceil(count / (4 * div)). Reading: 7-day period =>
  // ceil(count / div). Divisor = (period/7) * div. `div` defaults to divOf(ball).
  function masteredDailyLimit(ball, div) {
    div = div || divOf(ball);
    var top = ball.S.MASTERED, period = masteredDays(ball);
    var horizon = dueDay(Date.now(), period), count = 0;
    ball.mastered.forEach(function (i) {
      if (WORDS[i]._excluded || states.get(i) !== top) return;
      if (masteredDueAt(ball, i) < horizon) count++;
    });
    return Math.ceil(count / ((period / 7) * div));
  }
  // Weekly cap: the whole weekly bucket spread over the session divider =>
  // ceil(size / div). `div` defaults to divOf(ball).
  function weeklyDailyLimit(ball, div) {
    div = div || divOf(ball);
    var count = 0;
    ball.learned.forEach(function (i) { if (dueAt.has(i) && !WORDS[i]._excluded) count++; });
    return Math.ceil(count / div);
  }
  // Mastered words due right now (this phase's plateau).
  function masteredDueNow(ball) {
    var top = ball.S.MASTERED, now = Date.now(), c = 0;
    ball.mastered.forEach(function (i) {
      if (WORDS[i]._excluded || states.get(i) !== top) return;
      if (now >= masteredDueAt(ball, i)) c++;
    });
    return c;
  }
  // Weekly words due right now.
  function weeklyDueNow(ball) {
    var now = Date.now(), c = 0;
    ball.learned.forEach(function (i) {
      if (!dueAt.has(i) || WORDS[i]._excluded) return;
      if (now >= dayStart(dueAt.get(i))) c++;
    });
    return c;
  }
  // Remaining quota for today = cap minus already quizzed today.
  function masteredRemaining(ball) {
    rolloverDaily();
    return Math.max(0, masteredDailyLimit(ball) - dailyQuiz[ball.reading ? "rm" : "wm"]);
  }
  function weeklyRemaining(ball) {
    rolloverDaily();
    return Math.max(0, weeklyDailyLimit(ball) - dailyQuiz.ww);
  }
  // How many mastered / weekly words to actually quiz today = due now, capped by
  // the remaining daily quota (the smoothed amount).
  function masteredToday(ball) { return Math.min(masteredDueNow(ball), masteredRemaining(ball)); }
  function weeklyToday(ball) { return Math.min(weeklyDueNow(ball), weeklyRemaining(ball)); }
  // Would dropping to the clear divider (1) still surface at least one due review
  // card today? (cap at divider 1, minus what's already been quizzed today, clamped
  // by what's actually due.) Used to decide "drain due" vs "climb for new words".
  function reviewsAtContinue(ball) {
    rolloverDaily();
    var mCap = Math.max(0, masteredDailyLimit(ball, SESSION_DIVIDER_CLEAR) - dailyQuiz[ball.reading ? "rm" : "wm"]);
    var m = Math.min(masteredDueNow(ball), mCap);
    var w = 0;
    if (!ball.reading) {
      var wCap = Math.max(0, weeklyDailyLimit(ball, SESSION_DIVIDER_CLEAR) - dailyQuiz.ww);
      w = Math.min(weeklyDueNow(ball), wCap);
    }
    return (m + w) > 0;
  }
  // New-word room under the Max-words cap at a given divider (per mode): a bigger
  // divider shrinks the reserved review quota in acquiredCount, freeing new slots.
  function newRoom(ball, div) { return Math.max(0, poolTarget(ball.reading) - ball.acquiredCount(div)); }
  // Is there a brand-new word available to introduce in this phase?
  function newWordAvailable(ball) {
    return ball.reading ? (ball.pickNextWord() != null) : (ball.nextWritingCandidate() != null);
  }
  // Climbing target: smallest divider above the current that frees >= NEW_WORDS_PER_STEP
  // more new-word slots; if none does (large backlog), jump straight to the max (7).
  function climbTarget(ball) {
    var c = divOf(ball);
    if (c >= SESSION_DIVIDER_MAX) return SESSION_DIVIDER_MAX;
    var base = newRoom(ball, c);
    for (var d = c + 1; d <= SESSION_DIVIDER_MAX; d++) {
      if (newRoom(ball, d) - base >= NEW_WORDS_PER_STEP) return d;
    }
    return SESSION_DIVIDER_MAX;
  }
  // Would pressing "Continue quizzing" now surface anything more today? True if more
  // due reviews can be drained (divider 1), or climbing toward 7 could admit new words.
  function continuePossible(ball) {
    rolloverDaily();
    if (reviewsAtContinue(ball)) return true;
    return newRoom(ball, SESSION_DIVIDER_MAX) > newRoom(ball, divOf(ball)) && newWordAvailable(ball);
  }
  function pad(n) { return n < 10 ? "0" + n : "" + n; }

  // ----------------------------------------------------------- persistence
  var KEY = "jukugo.v1";
  var LEGACY_KEY = "ballGame.v1";   // pre-rename key; read once if new key is absent
  var settings = { showFinnish: true, romaji: false, learningSpeed: SPEED_DEFAULT };
  // Single progress structure: end-of-day snapshot of each stage's count.
  var progress = { dailyStages: {} };   // { 'YYYY-MM-DD': {rl,rd,rm,wl,wd,wm} }
  var unlockedLevel = 1;                 // reading curriculum level (writing has none)
  var balls = { recognition: new Ball("reading"), production: new Ball("writing") };
  var activeMode = "recognition";

  function migrateSettings() {
    if (settings.romaji == null) settings.romaji = false;
    if (settings.learningSpeed == null) settings.learningSpeed = SPEED_DEFAULT;
    delete settings.poolTarget;
    delete settings.poolTargetRead;    // replaced by the single learningSpeed setting
    delete settings.poolTargetWrite;
    delete settings.acquireGapHours;   // spacing gap is now fixed at 30 min
    delete settings.quizDaysPerWeek;   // replaced by the session-automated divider
  }
  function rebuildAll() {
    balls.recognition.unlocked = unlockedLevel;
    balls.recognition.rebuildDerived();
    balls.production.rebuildDerived();
  }

  function load() {
    var raw = null;
    try { raw = JSON.parse(localStorage.getItem(KEY) || localStorage.getItem(LEGACY_KEY)); } catch (e) {}
    if (!raw) return false;
    activeMode = raw.activeMode || "recognition";
    if (raw.settings) settings = raw.settings;
    if (raw.dailyQuiz && raw.dailyQuiz.date) {
      dailyQuiz = raw.dailyQuiz;
      // Backfill session fields for saves made before they existed; drop the
      // obsolete batch counters (br/bw) from the previous divider scheme.
      if (dailyQuiz.dr == null) dailyQuiz.dr = SESSION_DIVIDER_START;
      if (dailyQuiz.dw == null) dailyQuiz.dw = SESSION_DIVIDER_START;
      if (dailyQuiz.pr == null) dailyQuiz.pr = 0;
      if (dailyQuiz.pw == null) dailyQuiz.pw = 0;
      delete dailyQuiz.br; delete dailyQuiz.bw;
    }
    migrateSettings();
    states.clear(); lastQuiz.clear(); dueAt.clear();
    if (raw.schemaVersion >= 3 && raw.states) {
      for (var idx in raw.states) states.set(+idx, raw.states[idx]);
      if (raw.lastQuizzedAt) for (var k in raw.lastQuizzedAt) lastQuiz.set(+k, raw.lastQuizzedAt[k]);
      if (raw.dueAt) for (var kd in raw.dueAt) dueAt.set(+kd, raw.dueAt[kd]);
      unlockedLevel = raw.unlockedLevel || 1;
      progress = raw.progress && raw.progress.dailyStages ? raw.progress : { dailyStages: {} };
    } else if (raw.schemaVersion >= 2 && raw.states) {
      for (var idx2 in raw.states) states.set(+idx2, raw.states[idx2]);
      if (raw.lastQuizzedAt) for (var k2 in raw.lastQuizzedAt) lastQuiz.set(+k2, raw.lastQuizzedAt[k2]);
      unlockedLevel = (raw.reading && raw.reading.unlockedLevel) || 1;
      progress = { dailyStages: {} };    // old ball-size curve is dropped
    } else if (raw.modes) {
      migrateV1(raw);
    } else {
      return false;
    }
    // Backfill: an already-started word with no recorded last-quiz time predates
    // timestamp tracking (legacy/migrated data). Mark it quizzed-long-ago
    // (sentinel 1ms) so it isn't mislabeled as a brand-new word and is treated as
    // due for review. Freshly introduced words carry an explicit 0 (set by
    // addLearning) and stay "new" until first graded.
    states.forEach(function (st, idx) { if (!lastQuiz.has(idx)) lastQuiz.set(idx, 1); });
    rebuildAll();
    return true;
  }

  // Fold the old two-ball save (schema 1: independent recognition/production
  // states) into the single linear path. Any writing progress implies reading
  // mastery, so a production state maps straight onto the writing segment.
  function migrateV1(raw) {
    var rec = (raw.modes.recognition || {}), pro = (raw.modes.production || {});
    var rs = rec.states || {}, ps = pro.states || {};
    var rlast = rec.lastQuizzedAt || {}, plast = pro.lastQuizzedAt || {};
    var seen = {};
    function put(idx) {
      if (seen[idx]) return; seen[idx] = 1;
      var p = ps[idx], r = rs[idx], st, t;
      if (p === "mastered") { st = W_MASTERED; }
      else if (p === "learned") { st = W_LEARNED; }
      else if (p === "learning") { st = W_LEARNING; }
      else if (r === "mastered") { st = R_MASTERED; }
      else if (r === "learned") { st = R_LEARNED; }
      else if (r === "learning") { st = R_LEARNING; }
      else return;                         // no progress on this word
      states.set(+idx, st);
      t = (p != null && plast[idx] != null) ? plast[idx] : rlast[idx];
      if (t != null) lastQuiz.set(+idx, t);
    }
    for (var a in rs) put(a);
    for (var b in ps) put(b);
    unlockedLevel = rec.unlockedLevel || 1;
    progress = { dailyStages: {} };
  }

  function save() {
    var st = {}, last = {}, due = {};
    states.forEach(function (s, idx) { st[idx] = s; });
    lastQuiz.forEach(function (t, idx) { if (states.has(idx)) last[idx] = t; });
    dueAt.forEach(function (t, idx) { if (states.has(idx)) due[idx] = t; });
    var out = {
      schemaVersion: 3, activeMode: activeMode, settings: settings,
      states: st, lastQuizzedAt: last, dueAt: due, dailyQuiz: dailyQuiz,
      unlockedLevel: balls.recognition.unlocked, progress: progress
    };
    try { localStorage.setItem(KEY, JSON.stringify(out)); } catch (e) {}
  }

  function ball() { return balls[activeMode]; }

  // ------------------------------------------------------------------- rounds
  // A round quizzes at most one word from each bucket; empty/not-due buckets are
  // skipped. The buckets pulled are:
  //   Reading: mastered refresher, retention (learned), acquisition (new).
  //   Writing: acquisition (read-mastered candidate / write-learning re-drill),
  //            ask-next-day, ask-next-week, mastered.
  // The final order is shuffled so the card's position never reveals its bucket.
  var queue = [];            // pending cards this round: {idx, isNew?}

  function buildRound() {
    var b = ball();
    b.maybeUnlock();
    rolloverDaily();
    queue = [];
    var exclude = new Set();
    // Add a picked word to the round (no-op if none / already queued this round).
    function slot(idx) {
      if (idx == null || exclude.has(idx)) return;
      exclude.add(idx);
      queue.push({ idx: idx });
    }
    // Acquisition slot: pull the next learning/candidate word and tag first-sees.
    function acquire() {
      var a = b.chooseAcquire();
      if (a == null || exclude.has(a)) return;
      exclude.add(a);
      // "new" = first time this word is seen in the current phase. Reading: never
      // graded (lastQuiz <= 0). Writing: still in r_mastered, i.e. not yet moved
      // into the write path.
      var isNew = b.reading ? ((b.last.get(a) || 0) <= 0) : (states.get(a) === R_MASTERED);
      queue.push({ idx: a, isNew: isNew });
    }

    if (b.reading) {
      if (masteredRemaining(b) > 0) slot(b.pickMastered(exclude));  // smoothed monthly
      slot(b.pickAskDay(exclude));
      acquire();
    } else {
      acquire();                    // read-mastered / learning
      slot(b.pickAskDay(exclude));  // ask next day
      if (weeklyRemaining(b) > 0) slot(b.pickAskWeek(exclude));     // smoothed weekly
      if (masteredRemaining(b) > 0) slot(b.pickMastered(exclude));  // smoothed monthly
    }
    // Fisher-Yates shuffle so bucket order can't be inferred from card position.
    for (var i = queue.length - 1; i > 0; i--) {
      var j = (Math.random() * (i + 1)) | 0;
      var tmp = queue[i]; queue[i] = queue[j]; queue[j] = tmp;
    }
  }

  function nextCard() {
    // Session gating: once paused ("I am done for now") stop handing out cards so
    // the pop-up / paused message can show.
    if (sessionPaused[activeMode]) return null;
    if (!queue.length) buildRound();
    if (!queue.length) return null;    // nothing to do (shouldn't happen)
    return queue.shift();
  }

  function grade(card, g) {            // g: 'know'|'good'|'week'|'hard'
    var b = ball(), idx = card.idx, now = Date.now(), st0 = states.get(idx);
    // Classify the card's source bucket (from its state BEFORE enterBall mutates):
    var fromMastered = (st0 === b.S.MASTERED);              // mastered refresher
    var fromWeekly = (st0 === b.S.LEARNED && dueAt.has(idx)); // "ask next week"
    // Tally today's smoothed buckets so the per-day caps hold across the session.
    rolloverDaily();
    if (fromMastered) dailyQuiz[b.reading ? "rm" : "wm"]++;
    else if (fromWeekly) dailyQuiz.ww++;
    if (g === "know") b.enterBall(idx, "mastered");
    else if (g === "good" || g === "week") b.enterBall(idx, "learned");
    else b.toLearning(idx);            // hard
    b.last.set(idx, now);
    // Explicit next-due overrides (dueAt):
    //   "week" -> stay learned, defer ~1 week.
    //   "know" on a word ALREADY mastered (write) -> defer ~2 months, to offload
    //     familiar words from the monthly check. Newly-mastered words (from other
    //     buckets) keep the default ~1-month refresher.
    // Every other case clears any prior override.
    if (g === "week") dueAt.set(idx, dueDay(now, WEEK_DAYS));
    else if (g === "know" && fromMastered && !b.reading) dueAt.set(idx, dueDay(now, MASTERED_REPEAT_DAYS));
    else dueAt.delete(idx);
    recordDailyStages();               // snapshot per-stage counts for the curve
    save();
  }

  // ------------------------------------------------------------------- UI
  var current = null, step = 0;   // reveal step: recognition 0..1, production 0..2
  // "I am done for now" pauses the session per mode; cleared on re-entering the mode.
  var sessionPaused = { recognition: false, production: false };
  // "Continue quizzing": during the descending phase (0) each press lowers the
  // divider by one (3 -> 2 -> 1) to drain the due backlog gradually; once it reaches
  // 1 (or there is no due left to drain) it switches to the climbing phase (1),
  // where each press raises the divider toward 7 to admit new words in chunks of >=5.
  function startContinue() {
    var b = ball();
    rolloverDaily();
    var dk = b.reading ? "dr" : "dw", pk = b.reading ? "pr" : "pw";
    if (phaseOf(b) === 0 && reviewsAtContinue(b) && divOf(b) > SESSION_DIVIDER_CLEAR) {
      var nd = divOf(b) - 1;                       // gradual step down
      dailyQuiz[dk] = nd;
      if (nd <= SESSION_DIVIDER_CLEAR) dailyQuiz[pk] = 1;   // bottom reached -> climb next
    } else {
      dailyQuiz[pk] = 1;                           // climbing phase
      dailyQuiz[dk] = climbTarget(b);              // raise toward 7 for new words
    }
    sessionPaused[activeMode] = false;
    save();
  }

  function $(id) { return document.getElementById(id); }
  function h(tag, cls, txt) { var e = document.createElement(tag); if (cls) e.className = cls; if (txt != null) e.textContent = txt; return e; }

  function render() {
    renderHud();
    var view = $("view");
    if (currentTab === "progress") {
      // Settings edits re-render the whole progress/settings view; rebuilding
      // #view (the sole scroll container) would otherwise snap it back to the
      // top. Preserve the scroll position so editing a stepper stays in place.
      var sy = view.scrollTop;
      renderProgress(view);
      view.scrollTop = sy;
      return;
    }
    // Read/Write: the stat numbers live in their fixed slot above #view. (On the
    // progress tab renderProgress moves #hud into the scroll area so the numbers
    // scroll away with the rest.) Restore it here before rebuilding the card.
    var hud = $("hud");
    if (hud.parentNode !== document.body) document.body.insertBefore(hud, view);
    renderCard(view);
  }

  // Simple counts of words at each stage of the single linear path (§6). Each
  // started word falls in exactly one of the seven buckets:
  //   read: learning(rl) | learned(rd) | mastered(rm)
  //   write: learning(wl) | learned-next-day(wd) | learned-next-week(ww) | mastered(wm)
  function stageCounts() {
    var c = { rl: 0, rd: 0, rm: 0, wl: 0, wd: 0, ww: 0, wm: 0 };
    states.forEach(function (st, idx) {
      if (WORDS[idx]._excluded) return;       // hidden card: don't count
      // "read learning" = words in the reading pool that have actually been
      // quizzed at least once. Unqueried pool words (lastQuiz === 0) are just
      // capacity under the max cap and shouldn't inflate the count.
      if (st === R_LEARNING) { if ((lastQuiz.get(idx) || 0) !== 0) c.rl++; }
      else if (st === R_LEARNED) c.rd++;
      else if (st === R_MASTERED) c.rm++;
      else if (st === W_LEARNING) c.wl++;
      // write-learned splits into two buckets: words deferred ~1 week via the
      // "Ask again next week" grade (dueAt set) vs. the default next-day schedule.
      else if (st === W_LEARNED) { if (dueAt.has(idx)) c.ww++; else c.wd++; }
      else if (st === W_MASTERED) c.wm++;
    });
    return c;
  }

  // How many words in each bucket are due to be quizzed right now, using the same
  // readiness rules as the pickers: learning words past the 30-min gap, learned
  // words past their day/week cooldown, mastered words past the ~4-week refresher.
  // For the learning stage (rl/wl) we also count words becoming due within the next
  // DUE_SOON_MS (15 min), so the count gives a little warning before they land.
  // Each due number counts ONLY words that are actually in that bucket, so it can
  // never exceed the bucket's own size (read-mastered candidates are NOT counted
  // as write-learning — they only become w_learning on their first write quiz).
  // The monthly (rm/wm) and weekly (ww) buckets are SMOOTHED: their due number is
  // today's scheduled share (due now, capped by the per-day quota), not the full
  // deferred backlog — matching what the round machinery will actually quiz today.
  function dueCounts() {
    var d = { rl: 0, rd: 0, rm: 0, wl: 0, wd: 0, ww: 0, wm: 0 };
    var now = Date.now(), soon = ACQUIRE_GAP_MS - DUE_SOON_MS;
    states.forEach(function (st, idx) {
      if (WORDS[idx]._excluded) return;
      var last = lastQuiz.get(idx) || 0;
      if (st === R_LEARNING) { if (last !== 0 && now - last >= soon) d.rl++; }
      else if (st === R_LEARNED) { if (now >= dueDay(last, RETENTION_DAYS)) d.rd++; }
      else if (st === W_LEARNING) { if (last !== 0 && now - last >= soon) d.wl++; }
      else if (st === W_LEARNED) {
        if (!dueAt.has(idx) && now >= dueDay(last, RETENTION_DAYS)) d.wd++;  // "ask tomorrow"
      }
    });
    // Smoothed per-day share of the monthly and weekly buckets.
    d.rm = masteredToday(balls.recognition);
    d.wm = masteredToday(balls.production);
    d.ww = weeklyToday(balls.production);
    return d;
  }

  function renderHud() {
    var c = stageCounts();
    // Read-mastered (rm) and write-learning (wl) are now separate buckets: rm
    // shows only in the read view, wl only in the write view.
    $("sRL").textContent = c.rl;
    $("sRD").textContent = c.rd;
    $("sRM").textContent = c.rm;
    $("sWL").textContent = c.wl;
    $("sWD").textContent = c.wd;
    $("sWW").textContent = c.ww;
    $("sWM").textContent = c.wm;
    // Second line per bucket: how many are due to be quizzed right now. Hidden at
    // 0 but with visibility (not display) so its space is kept and the label below
    // doesn't shift.
    var due = dueCounts();
    function setDue(id, n) { var e = $(id); e.textContent = n; e.style.visibility = n ? "" : "hidden"; }
    setDue("dRL", due.rl);
    setDue("dRD", due.rd);
    setDue("dRM", due.rm);
    setDue("dWL", due.wl);
    setDue("dWD", due.wd);
    setDue("dWW", due.ww);
    setDue("dWM", due.wm);
    var prog = currentTab === "progress";
    // Show only the relevant buckets per view (read = new/learning/mastered,
    // write = write-learning/next-day/next-week/mastered). Progress shows all.
    var hudView = prog ? "progress" : (activeMode === "recognition" ? "read" : "write");
    $("stats").className = "stats view-" + hudView;
    $("sRMlabel").textContent = prog ? "read mastered" : "mastered";
    $("modeRead").classList.toggle("on", !prog && activeMode === "recognition");
    $("modeWrite").classList.toggle("on", !prog && activeMode === "production");
    $("modeProgress").classList.toggle("on", prog);
  }

  // Progress curve = end-of-day snapshot of every stage count. Overwriting the
  // day's entry on each grade leaves the last (end-of-day) value per day.
  function recordDailyStages() {
    var c = stageCounts();
    progress.dailyStages[ymdOf(Date.now())] =
      { rl: c.rl, rd: c.rd, rm: c.rm, wl: c.wl, wd: c.wd, ww: c.ww, wm: c.wm };
  }

  // Modified-Hepburn romaji from a kana reading (readings are 100% clean kana).
  // Long vowels use macrons (\u304b\u3046 -> k\u014d, \u30b3\u30fc\u30d2\u30fc -> k\u014dh\u012b); \u3063 doubles the next
  // consonant (\u30de\u30c3\u30c1\u30e3 -> matcha); \u3093 gets an apostrophe before a vowel or y
  // (\u3057\u3093\u3044\u3061 -> shin'ichi). ei/ii are kept as-is per common usage.
  var RO_MONO = {
    "\u3042":"a","\u3044":"i","\u3046":"u","\u3048":"e","\u304a":"o",
    "\u304b":"ka","\u304d":"ki","\u304f":"ku","\u3051":"ke","\u3053":"ko",
    "\u304c":"ga","\u304e":"gi","\u3050":"gu","\u3052":"ge","\u3054":"go",
    "\u3055":"sa","\u3057":"shi","\u3059":"su","\u305b":"se","\u305d":"so",
    "\u3056":"za","\u3058":"ji","\u305a":"zu","\u305c":"ze","\u305e":"zo",
    "\u305f":"ta","\u3061":"chi","\u3064":"tsu","\u3066":"te","\u3068":"to",
    "\u3060":"da","\u3062":"ji","\u3065":"zu","\u3067":"de","\u3069":"do",
    "\u306a":"na","\u306b":"ni","\u306c":"nu","\u306d":"ne","\u306e":"no",
    "\u306f":"ha","\u3072":"hi","\u3075":"fu","\u3078":"he","\u307b":"ho",
    "\u3070":"ba","\u3073":"bi","\u3076":"bu","\u3079":"be","\u307c":"bo",
    "\u3071":"pa","\u3074":"pi","\u3077":"pu","\u307a":"pe","\u307d":"po",
    "\u307e":"ma","\u307f":"mi","\u3080":"mu","\u3081":"me","\u3082":"mo",
    "\u3084":"ya","\u3086":"yu","\u3088":"yo",
    "\u3089":"ra","\u308a":"ri","\u308b":"ru","\u308c":"re","\u308d":"ro",
    "\u308f":"wa","\u3090":"wi","\u3091":"we","\u3092":"o","\u3093":"n","\u3094":"vu",
    "\u3041":"a","\u3043":"i","\u3045":"u","\u3047":"e","\u3049":"o",
    "\u3083":"ya","\u3085":"yu","\u3087":"yo","\u3063":""
  };
  var RO_YOON = {
    "\u304d":"ky","\u304e":"gy","\u3057":"sh","\u3058":"j","\u3061":"ch","\u3062":"j",
    "\u306b":"ny","\u3072":"hy","\u3073":"by","\u3074":"py","\u307f":"my","\u308a":"ry"
  };
  var RO_SMALL = { "\u3083":"a","\u3085":"u","\u3087":"o" };
  var RO_DIGRAPH = {
    "\u3075\u3041":"fa","\u3075\u3043":"fi","\u3075\u3047":"fe","\u3075\u3049":"fo",
    "\u3094\u3041":"va","\u3094\u3043":"vi","\u3094\u3047":"ve","\u3094\u3049":"vo",
    "\u3066\u3043":"ti","\u3067\u3043":"di","\u3068\u3045":"tu","\u3069\u3045":"du",
    "\u3046\u3043":"wi","\u3046\u3047":"we","\u3046\u3049":"wo",
    "\u3057\u3047":"she","\u3061\u3047":"che","\u3058\u3047":"je",
    "\u3064\u3041":"tsa","\u3064\u3043":"tsi","\u3064\u3047":"tse","\u3064\u3049":"tso"
  };
  function kanaToRomaji(kana) {
    if (!kana) return "";
    var s = "";
    for (var i = 0; i < kana.length; i++) {          // katakana -> hiragana (keep \u30fc)
      var c = kana.charCodeAt(i);
      s += (c >= 0x30A1 && c <= 0x30F6) ? String.fromCharCode(c - 0x60) : kana[i];
    }
    var units = [], j = 0, sokuon = false;
    while (j < s.length) {
      var ch = s[j], nx = s[j + 1] || "";
      if (ch === "\u30FC") { units.push("~"); j++; continue; }   // long-vowel mark
      if (ch === "\u3063") { sokuon = true; j++; continue; }     // small tsu
      var rom, adv = 1;
      if (nx && RO_DIGRAPH[ch + nx]) { rom = RO_DIGRAPH[ch + nx]; adv = 2; }
      else if (RO_YOON[ch] && RO_SMALL[nx]) { rom = RO_YOON[ch] + RO_SMALL[nx]; adv = 2; }
      else if (RO_MONO[ch] != null) { rom = RO_MONO[ch]; }
      else { rom = ch; }
      if (sokuon) { rom = (rom.indexOf("ch") === 0) ? "t" + rom : (rom ? rom[0] + rom : rom); sokuon = false; }
      units.push(rom); j += adv;
    }
    for (var k = 0; k < units.length - 1; k++) {      // n' before a vowel or y
      if (units[k] === "n" && /^[aiueoy]/.test(units[k + 1])) units[k] = "n'";
    }
    var r = units.join("");
    r = r.replace(/a~/g, "\u0101").replace(/i~/g, "\u012b").replace(/u~/g, "\u016b")
         .replace(/e~/g, "\u0113").replace(/o~/g, "\u014d").replace(/~/g, "");
    r = r.replace(/ou/g, "\u014d").replace(/oo/g, "\u014d").replace(/uu/g, "\u016b").replace(/aa/g, "\u0101");
    return r;
  }
  function readingText(w) { return settings.romaji ? kanaToRomaji(w.r) : w.r; }

  // The "I am done for now" / "Continue quizzing" pop-up shown when the current
  // session batch is spent but more due reviews remain.
  function renderContinuePrompt(view) {
    view.innerHTML = "";
    var box = h("div", "empty");
    box.appendChild(h("div", "prompt-title", "Nice work \u2014 keep going?"));
    box.appendChild(h("div", "prompt-sub", "There are more words you can review or learn."));
    var actions = h("div", "actions " + (activeMode === "recognition" ? "read" : "write"));
    var done = h("button", "show", "I am done for now");
    done.onclick = function () { sessionPaused[activeMode] = true; current = null; step = 0; render(); };
    var cont = h("button", "know g-know", "Continue quizzing");
    cont.onclick = function () { startContinue(); current = null; step = 0; render(); };
    actions.appendChild(done);
    actions.appendChild(cont);
    box.appendChild(actions);
    view.appendChild(box);
  }

  function renderCard(view) {
    view.innerHTML = "";
    if (!current) current = nextCard();
    if (!current) {
      var b = ball();
      // The round is empty. If the user hasn't paused and a Continue could still
      // surface more today (drain due at divider 1, or climb toward 7 for new
      // words), offer the "Continue quizzing" pop-up.
      if (!sessionPaused[activeMode] && continuePossible(b)) {
        renderContinuePrompt(view);
        return;
      }
      // Same generic message for both modes; the specific reason (nothing due,
      // pool full, nothing mastered in reading yet, etc.) can vary.
      var msg = sessionPaused[activeMode]
        ? "Paused \u2014 switch away and back to this mode to keep going."
        : "Nothing to quiz right now.";
      view.appendChild(h("div", "empty", msg));
      return;
    }
    var w = WORDS[current.idx];
    var card = h("div", "card");
    // "new word" tag: reading = a never-graded word; writing = a word being quizzed
    // in writing for the first time (still r_mastered until this grade). buildRound
    // sets current.isNew per phase.
    if (current.isNew) card.appendChild(h("div", "newtag", "new word"));

    var front = h("div", "front");
    if (activeMode === "recognition") {
      front.appendChild(h("div", "jp big", w.s));
    } else {
      // production: prompt is the meaning; reading then kanji are revealed in steps
      front.appendChild(glossEls(w));
    }
    card.appendChild(front);

    var back = h("div", "back");
    if (activeMode === "recognition") {
      if (step >= 1) {                       // one reveal: reading + meaning
        back.appendChild(h("div", "reading", readingText(w)));
        back.appendChild(glossEls(w));
      }
    } else {
      if (step === 1) back.appendChild(h("div", "reading big", readingText(w))); // 1: reading only
      if (step >= 2) back.appendChild(h("div", "jp big", w.s));       // 2: kanji only
    }
    card.appendChild(back);
    view.appendChild(card);

    // grades appear only once everything is revealed (recognition: step 1,
    // production: step 2). Before that, a single "reveal" button advances a step.
    var lastStep = (activeMode === "recognition") ? 1 : 2;
    var actions = h("div", "actions " + (activeMode === "recognition" ? "read" : "write"));
    if (step < lastStep) {
      var label = (activeMode === "recognition") ? "Show answer"
                : (step === 0) ? "Show hiragana" : "Show kanji";
      var show = h("button", "show", label);
      show.onclick = function () { step++; render(); };
      actions.appendChild(show);
    } else {
      var knowLabel = (activeMode === "recognition") ? "Move to write practice" : "Ask again next month";
      actions.appendChild(gradeBtn(knowLabel, "know g-know"));
      if (activeMode !== "recognition") actions.appendChild(gradeBtn("Ask again next week", "week g-week"));
      actions.appendChild(gradeBtn("Ask again tomorrow", "good g-good"));
      actions.appendChild(gradeBtn("Keep quizzing", "hard g-hard"));
    }
    view.appendChild(actions);

    // Example sentence: the button is always available. What shows depends on the
    // quiz step:
    //   read  step 0: plain sentence (kanji, no furigana), translations hidden
    //   read  step 1: sentence with furigana + translations (after "Show answer")
    //   write step 0: translations only (Japanese hidden)
    //   write step 1: target word as kana + translations (after "Show hiragana")
    //   write step 2: full sentence with furigana + translations ("Show kanji")
    var exMode;
    if (activeMode === "recognition") exMode = (step >= 1) ? "full" : "bare";
    else exMode = (step >= 2) ? "full" : (step === 1) ? "kana" : "transonly";
    var exWrap = h("div", "examplewrap");
    renderExample(exWrap, w, exMode);
    view.appendChild(exWrap);
  }

  // ---- example sentences (app.md "Example sentences")
  var exampleState = null;   // transient: {idx, status:'loading'|'error', error}
  // Persisted cache of generated sentences, keyed by surface\u0001reading so it
  // survives reloads and works fully offline once a word has been queried once.
  var EXAMPLES_KEY = "jukugo.examples.v1";
  var LEGACY_EXAMPLES_KEY = "ballGame.examples.v1";   // pre-rename key
  var exampleCache = {};     // { "surface\u0001reading": sentenceObj }

  function exKey(w) { return w.s + "\u0001" + w.r; }
  function loadExamples() {
    try {
      var raw = JSON.parse(localStorage.getItem(EXAMPLES_KEY) || localStorage.getItem(LEGACY_EXAMPLES_KEY));
      if (raw && raw.items && typeof raw.items === "object") exampleCache = raw.items;
    } catch (e) { /* ignore corrupt cache */ }
  }
  function saveExamples() {
    try {
      localStorage.setItem(EXAMPLES_KEY,
        JSON.stringify({ schemaVersion: 1, items: exampleCache }));
    } catch (e) { /* quota/full: keep in memory only */ }
  }

  function renderExample(container, w, mode) {
    var st = (exampleState && exampleState.idx === current.idx) ? exampleState : null;
    var data = exampleCache[exKey(w)] || null;           // cache-first (offline)
    var loading = !!(st && st.status === "loading");
    // A word queried before offers a fresh generation; otherwise a first fetch.
    var btn = h("button", "exbtn", data ? "Get new example sentence" : "Get example sentence");
    btn.disabled = loading;
    btn.onclick = function () { fetchExample(current.idx, w); };
    // Sentence/translations first (honouring the reveal mode), button last.
    if (data) container.appendChild(exampleCard(data, w, mode));  // show saved even on error
    if (loading) { container.appendChild(h("div", "exmsg", "Generating\u2026")); }
    else if (st && st.status === "error") {
      container.appendChild(h("div", "exmsg err", st.error || "Failed to get example."));
    }
    container.appendChild(btn);
  }

  // OpenAI is called DIRECTLY from the browser using the user's own key (stored
  // on-device in settings.openaiKey). This lets the example button work from
  // file:// on a phone with no server. If no key is set we fall back to the
  // local server proxy (serve_app.py) so desktop dev still works.
  var OPENAI_URL = "https://api.openai.com/v1/chat/completions";
  var OPENAI_MODEL_DEFAULT = "gpt-4o-mini";
  // System prompt mirrors app.md "Example sentences" (and scripts/serve_app.py).
  var EX_SYSTEM = [
    "You are a native Japanese writer producing natural example sentences for learners. Output MUST be a single JSON object only (no markdown fences, no commentary before or after). Schema:",
    "{",
    '  "japanese": string,',
    '  "japanese_char_count": number,',
    '  "furigana": [ { "kanji_span": string, "reading_hiragana": string } ],',
    '  "target_used": string,',
    '  "target_reading_hiragana": string,',
    '  "english": string,',
    '  "finnish": string',
    "}",
    "Rules:",
    '1. NATURALNESS IS THE TOP PRIORITY. Write a sentence a native speaker would genuinely say or write. Pick a concrete, everyday situation that matches how the target word is really used, with its typical collocations and particles. Avoid: translationese (English-shaped Japanese), stiff or padded textbook phrasing, forcing/tacking on the target word, vague filler, and unnatural word combinations. Also avoid these clumsy learner-textbook habits: starting with \u79c1\u306f unless truly needed, overusing \u3068\u3066\u3082/\u975e\u5e38\u306b, and generic \u300c\u3053\u308c\u306f\u301c\u3067\u3059\u300d filler; use a specific, natural subject and context instead. If the most natural sentence is simple, keep it simple. Before answering, silently re-read your sentence and fix anything a native speaker would find odd.',
    '2. Include the target naturally. If the target is a noun/na-adjective/suru-noun, use it verbatim (identical Unicode sequence) and build the sentence around it as-is (e.g. add \u3059\u308b/\u306a/\u3060). If the target is a verb, DO NOT keep the plain dictionary form: conjugate it the way a native speaker naturally would here \u2014 PREFER the polite -\u307e\u3059 form or the -\u3066/-\u3067 (te) form, which usually read most naturally in an example sentence (see rule 7). Never distort the sentence just to include the target.',
    "3. Register: natural everyday Japanese, standard polite form (\u3067\u3059/\u307e\u3059) by default, or plain form when that reads more naturally. Not terse news-headline style, not overly formal. No spoken colloquialisms, no youth/internet slang, no net abbreviations (e.g. \u3084\u3063\u3071, \u30de\u30b8, w, \u8349).",
    '4. Length: "japanese" must be at most 50 Unicode scalar values (code points). Count only "japanese", not translations. "japanese_char_count" must equal that length. Prefer one complete, natural sentence over a fragment.',
    '5. "furigana": ordered left-to-right. Each "kanji_span" is a non-empty substring of "japanese" consisting only of Han (kanji) characters as used in that sentence. Spans must not overlap, must appear in order. CRITICAL: annotate EVERY kanji in "japanese" \u2014 the spans together must cover every single kanji code point, including common/easy words (e.g. \u90e8\u5c4b, \u4e2d, \u79c1, \u65e5\u672c, \u898b). Do NOT annotate only one word and leave the rest bare; partial coverage is wrong. "reading_hiragana" is the hiragana for that span in this sentence (correct compound readings; okurigana kana stay OUTSIDE the span). E.g. for \u554f\u3046 the span is "\u554f" with reading "\u3068" (NOT "\u3068\u3046") and the \u3046 stays as plain kana; for \u98df\u3079\u308b the span is "\u98df" with reading "\u305f" and \u3079\u308b stays as kana. If "japanese" contains no kanji, use [].',
    '6. "english" and "finnish": natural, full-sentence translations of "japanese" \u2014 idiomatic, not word-for-word glosses.',
    '7. VERBS: conjugate the target verb naturally rather than leaving it in dictionary form. Prefer the polite -\u307e\u3059 form or the -\u3066/-\u3067 (te) form; other natural conjugations (past, negative, etc.) are also fine. Example: for target "\u98df\u3079\u308b", write "\u6bce\u671d\u30d1\u30f3\u3092\u98df\u3079\u307e\u3059\u3002" or "\u30d1\u30f3\u3092\u98df\u3079\u3066\u304b\u3089\u51fa\u304b\u3051\u307e\u3059\u3002" \u2014 not "\u98df\u3079\u308b" bare.',
    '8. READING MATCH (critical for single kanji): the target\u2019s kanji MUST be pronounced with the reading given as the reading hint in the user message. E.g. target "\u4e0a" with hint "\u3046\u3048" must be used read as \u3046\u3048 (e.g. \u673a\u306e\u4e0a\u306b\u3042\u308a\u307e\u3059) \u2014 NEVER as \u3058\u3087\u3046 (\u4e0a\u624b) or \u3042\u304c\u308b. If that reading does not fit, change the sentence, not the reading.',
    '8b. SINGLE-KANJI ON-YOMI: if the target is a single kanji whose reading is an on-yomi that normally occurs only inside compounds, use it INSIDE a natural compound word that is actually read with that reading. E.g. for target "\u65b0" with hint "\u3057\u3093", use it in \u65b0\u805e (\u3057\u3093\u3076\u3093), \u65b0\u5e74 (\u3057\u3093\u306d\u3093), \u65b0\u4eba (\u3057\u3093\u3058\u3093). You MUST NOT substitute a different word that merely shares the kanji with another reading \u2014 e.g. do NOT use \u65b0\u3057\u3044 (\u3042\u305f\u3089\u3057\u3044). Never attach okurigana to the single kanji to form a kun-reading word. Set "target_used" to that compound (or the bare kanji) and "target_reading_hiragana" to its reading.',
    '9. "target_used": the exact substring of "japanese" (identical Unicode) that realizes the target, conjugated exactly as it appears in the sentence. "target_reading_hiragana": the hiragana reading of "target_used" as pronounced in this sentence (for a verb, the reading of the whole conjugated form).',
    'Naturalness example: for target "\u4f1a\u8b70", a good sentence is "\u660e\u65e5\u306e\u4f1a\u8b70\u306f\u4e5d\u6642\u304b\u3089\u59cb\u307e\u308a\u307e\u3059\u3002" (concrete, everyday). A bad one shoehorns the word or reads like a translated English sentence.',
    'Furigana coverage example: for "japanese" = "\u90e8\u5c4b\u306e\u4e2d\u306b\u306f\u660e\u304b\u308a\u304c\u706f\u3063\u3066\u3044\u308b", "furigana" MUST cover every kanji: [{"kanji_span":"\u90e8\u5c4b","reading_hiragana":"\u3078\u3084"},{"kanji_span":"\u4e2d","reading_hiragana":"\u306a\u304b"},{"kanji_span":"\u660e","reading_hiragana":"\u3042"},{"kanji_span":"\u706f","reading_hiragana":"\u3068\u3082"}] \u2014 not just one of them.'
  ].join("\n");

  function exUserPrompt(target, reading) {
    return "Target word/phrase: " + target +
      "\nRequired reading of the target (hiragana): " + (reading || "") +
      "\nThe target's kanji must be pronounced with exactly this reading (rule 8). " +
      "If the target is a verb, conjugate it naturally \u2014 the -\u307e\u3059 or -\u3066/-\u3067 form is preferred (rules 2 & 7); do not leave it in dictionary form." +
      "\n\nGenerate one example sentence JSON as specified in the system message.";
  }

  // --- helpers for example validation
  function isKanjiChar(ch) { return /[\u3400-\u9fff\uf900-\ufaff]/.test(ch); }
  function kanjiPrefix(s) {                                  // leading run of kanji
    var out = "";
    for (var i = 0; i < s.length; i++) { if (isKanjiChar(s[i])) out += s[i]; else break; }
    return out;
  }
  // Verb heuristic from the English gloss (JMdict-style "to ..." senses). Combined
  // with a reading that ends in an う-row kana (dictionary form okurigana).
  function isVerbWord(w) {
    var e = (w.e || "").trim();
    return (/^to\s+\S/i.test(e) || /;\s*to\s+\S/i.test(e)) && /[\u3046\u304f\u3050\u3059\u3064\u306c\u3076\u3080\u308b]$/.test(w.r || "");
  }
  function normKana(s) { return (s || "").trim().replace(/\u30fc/g, ""); }

  // Validate + normalize. Two goals beyond the basics:
  //  - verbs may appear conjugated (‑ます/‑て/etc.), not just the dictionary form;
  //  - a single-kanji target must be read with the card's reading (not another
  //    on/kun reading of the same glyph).
  // furigana stays lenient (display-only). Returns clean obj or null.
  function exValidate(obj, w) {
    if (!obj || typeof obj !== "object") return null;
    var jp = obj.japanese;
    if (typeof jp !== "string" || !jp) return null;
    if (Array.from(jp).length > 50) return null;             // <=50 code points
    var target = w.s, reading = w.r || "";
    var singleKanji = Array.from(target).length === 1 && isKanjiChar(target);
    var verb = isVerbWord(w);
    var used = (typeof obj.target_used === "string" && obj.target_used &&
                jp.indexOf(obj.target_used) >= 0) ? obj.target_used : null;
    var usedReading = (typeof obj.target_reading_hiragana === "string") ? obj.target_reading_hiragana : "";

    // --- target present? (verbs: accept any conjugation)
    var present = false;
    if (jp.indexOf(target) >= 0) present = true;             // base/dictionary form used
    else if (verb) {
      var ks = kanjiPrefix(target);
      if (used) present = true;                              // model reported the conjugated form
      else if (ks && jp.indexOf(ks) >= 0) present = true;    // same kanji stem present
    } else if (used) {
      present = true;                                        // rare non-verb fallback
    }
    if (!present) return null;

    // --- reading match for single-kanji targets (fixes wrong on/kun reading,
    // e.g. card 新/しん must NOT be satisfied by 新しい read あたらしい). The kanji
    // may be used standalone or inside an all-kanji compound (where an on-yomi
    // like しん naturally lives), but never as the stem of an okurigana word.
    if (singleKanji && reading) {
      var want = normKana(reading);
      var rr = normKana(usedReading);
      if (used) {
        if (/[\u3040-\u30ff]/.test(used)) return null;       // kanji + kana okurigana -> different (kun) word
        if (used === target) {                               // standalone kanji
          if (rr && rr !== want) return null;
        } else {                                             // all-kanji compound
          if (rr && rr.indexOf(want) < 0) return null;       // target reading must appear in the compound reading
        }
      } else if (rr) {
        if (rr !== want) return null;                        // model used a different reading
      } else {
        // no reported reading: fall back to furigana for a span equal to the kanji
        var f0 = Array.isArray(obj.furigana) ? obj.furigana : [];
        for (var k = 0; k < f0.length; k++) {
          if (f0[k] && f0[k].kanji_span === target &&
              normKana(f0[k].reading_hiragana) !== want) return null;
        }
      }
    }

    var fur = Array.isArray(obj.furigana) ? obj.furigana : [];
    var clean = [];
    for (var i = 0; i < fur.length; i++) {
      var it = fur[i];
      if (it && typeof it.kanji_span === "string" && it.kanji_span &&
          jp.indexOf(it.kanji_span) >= 0 && typeof it.reading_hiragana === "string") {
        clean.push({ kanji_span: it.kanji_span, reading_hiragana: it.reading_hiragana });
      }
    }
    // Remember the exact substring that realizes the target (conjugated verbs
    // are not the dictionary form) so correctedFurigana / the write-mode "Show
    // hiragana" step can locate and hide the target correctly.
    var region = used || (jp.indexOf(target) >= 0 ? target : "");
    return { japanese: jp, furigana: clean, target_used: region,
      english: obj.english || "", finnish: obj.finnish || "" };
  }

  // Effective key/model: a value typed into Settings wins; otherwise fall back
  // to the embedded per-device config (app/config.js -> window.__CONFIG__).
  function cfg() { return window.__CONFIG__ || {}; }
  function apiKey() { return ((settings.openaiKey || cfg().openaiKey) || "").trim(); }
  function apiModel() { return ((settings.openaiModel || cfg().openaiModel) || "").trim() || OPENAI_MODEL_DEFAULT; }

  function openaiDirect(target, reading) {
    var key = apiKey();
    var model = apiModel();
    var body = { model: model, temperature: 0.7, response_format: { type: "json_object" },
      messages: [ { role: "system", content: EX_SYSTEM },
                  { role: "user", content: exUserPrompt(target, reading) } ] };
    return fetch(OPENAI_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Authorization": "Bearer " + key },
      body: JSON.stringify(body)
    }).then(function (r) {
      return r.json().then(function (j) {
        if (!r.ok) throw new Error((j && j.error && j.error.message) || ("OpenAI HTTP " + r.status));
        var c = j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content;
        return JSON.parse(c);
      });
    });
  }

  // Direct call with a single retry on failed validation.
  function generateExampleDirect(w) {
    return openaiDirect(w.s, w.r).then(function (o) {
      var v = exValidate(o, w);
      if (v) return v;
      return openaiDirect(w.s, w.r).then(function (o2) {
        var v2 = exValidate(o2, w);
        if (v2) return v2;
        throw new Error("The model's sentence didn't pass the checks. Try again.");
      });
    });
  }

  function fetchExample(idx, w) {
    exampleState = { idx: idx, status: "loading" };
    render();
    var hasKey = !!apiKey();
    var p;
    if (hasKey) {
      p = generateExampleDirect(w);
    } else {
      p = fetch("api/example", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ target: w.s, reading: w.r })
      }).then(function (r) {
        return r.json().then(function (j) {
          if (!r.ok) throw new Error((j && j.error) || "Failed to get example.");
          return j;
        });
      });
    }
    p.then(function (data) {
      exampleCache[exKey(w)] = data;                          // cache + persist
      saveExamples();
      if (!exampleState || exampleState.idx !== idx) return;   // card moved on
      exampleState = null;                                     // saved sentence now shows from cache
      render();
    }).catch(function (e) {
      if (!exampleState || exampleState.idx !== idx) return;
      var msg = hasKey ? (e && e.message ? e.message : "Request failed.")
        : "Add your OpenAI API key in Settings (Progress tab) to use this on your phone.";
      exampleState = { idx: idx, status: "error", error: msg };
      render();
    });
  }

  function strEndsWith(s, suf) { return suf.length <= s.length && s.slice(s.length - suf.length) === suf; }

  // Fix a common model mistake: okurigana pulled INTO the target's ruby reading
  // (e.g. 問/とう instead of 問/と with う as okurigana). We derive the kanji
  // stem's reading from the dictionary entry (surface w.s + reading w.r), which
  // is conjugation-independent, so it also fixes 問います etc. Only spans equal to
  // the target's kanji stem are touched, so other words (e.g. 何/なに) are safe.
  function correctedFurigana(d, w) {
    var jp = d.japanese || "";
    var fur = (d.furigana || []).map(function (x) {
      return { kanji_span: x.kanji_span, reading_hiragana: x.reading_hiragana };
    });
    var stem = kanjiPrefix(w.s);                    // leading kanji of the dictionary form
    if (!stem) return fur;
    var okuri = w.s.slice(stem.length);             // kana okurigana in the dictionary form
    var dr = normKana(w.r || "");
    // Only simple "kanji + kana okurigana" words (okuri all-kana, reading ends
    // with it). Compound-verb stems (e.g. 話し合う) and okurigana-less words skip.
    if (!okuri || /[^\u3040-\u309f]/.test(okuri) || !strEndsWith(dr, okuri)) return fur;
    var kanjiReading = dr.slice(0, dr.length - okuri.length);   // reading of the kanji stem
    if (!kanjiReading) return fur;
    // Locate the target's own occurrence so we only fix that 問, never a 問 that
    // belongs to another word (e.g. 問題). The target starts with its kanji stem.
    var region = (d.target_used && jp.indexOf(d.target_used) >= 0) ? d.target_used
               : (jp.indexOf(w.s) >= 0 ? w.s : null);
    var at = region != null ? jp.indexOf(region) : -1;
    var pos = 0, loneIdx = [];
    for (var i = 0; i < fur.length; i++) {
      var sp = jp.indexOf(fur[i].kanji_span, pos);
      if (sp < 0) continue;
      pos = sp + fur[i].kanji_span.length;
      if (fur[i].kanji_span !== stem) continue;
      if (at >= 0) { if (sp === at) { fur[i].reading_hiragana = kanjiReading; return fur; } }
      else loneIdx.push(i);
    }
    // Unknown target position: only safe when there's exactly one lone-kanji span.
    if (at < 0 && loneIdx.length === 1) fur[loneIdx[0]].reading_hiragana = kanjiReading;
    return fur;
  }

  // mode -> what to render:
  //   "full"     Japanese with furigana + translations
  //   "kana"     target word as its reading, rest with furigana + translations
  //   "bare"     plain Japanese (kanji, no furigana), NO translations
  //   "transonly" translations only (Japanese omitted)
  function exampleCard(d, w, mode) {
    var box = h("div", "example");
    if (mode === "full") box.appendChild(furiganaEl(d.japanese, correctedFurigana(d, w)));
    else if (mode === "kana") box.appendChild(sentenceKanaEl(d, w));
    else if (mode === "bare") box.appendChild(h("div", "jp ex-jp", d.japanese || ""));
    if (mode !== "bare") {                                  // hide translations in bare mode
      if (d.english) box.appendChild(h("div", "ex-en", d.english));
      if (settings.showFinnish && d.finnish) box.appendChild(h("div", "ex-fi", d.finnish));
    }
    return box;
  }

  // Interleave kanji spans (as <ruby>) with plain kana, in order.
  function furiganaEl(jp, fur) {
    var wrap = h("div", "jp ex-jp");
    var pos = 0;
    for (var i = 0; i < fur.length; i++) {
      var span = fur[i] && fur[i].kanji_span, read = fur[i] && fur[i].reading_hiragana;
      if (!span) continue;
      var at = jp.indexOf(span, pos);
      if (at < 0) continue;
      if (at > pos) wrap.appendChild(document.createTextNode(jp.slice(pos, at)));
      var ruby = document.createElement("ruby");
      ruby.appendChild(document.createTextNode(span));
      var rt = document.createElement("rt"); rt.textContent = read || "";
      ruby.appendChild(rt);
      wrap.appendChild(ruby);
      pos = at + span.length;
    }
    if (pos < jp.length) wrap.appendChild(document.createTextNode(jp.slice(pos)));
    return wrap;
  }

  // Place each furigana span on the first not-yet-covered occurrence of its text.
  // Unlike a sequential indexOf scan, this does NOT drop a mis-ordered span into
  // plain text (which would leak the target kanji). Returns startIndex -> {len,read}.
  function spanIndex(jp, fur) {
    var covered = new Array(jp.length), map = {};
    for (var i = 0; i < fur.length; i++) {
      var span = fur[i] && fur[i].kanji_span; if (!span) continue;
      var read = fur[i].reading_hiragana || "", from = 0, at;
      while ((at = jp.indexOf(span, from)) >= 0) {
        var free = true;
        for (var j = 0; j < span.length; j++) if (covered[at + j]) { free = false; break; }
        if (free) {
          for (var j2 = 0; j2 < span.length; j2++) covered[at + j2] = true;
          map[at] = { len: span.length, read: read };
          break;
        }
        from = at + 1;
      }
    }
    return map;
  }

  // Write-mode "Show hiragana" view: the target kanji must stay hidden EVERYWHERE
  // it appears (including inside compounds) until "Show kanji". We walk the
  // sentence char by char: an annotated span containing a target kanji is shown as
  // its reading; other spans keep ruby furigana; a bare target kanji (unannotated)
  // becomes a □ placeholder so it can never leak; everything else is shown as-is.
  function sentenceKanaEl(d, w) {
    var jp = d.japanese || "";
    var fur = correctedFurigana(d, w);
    var tKanji = {};
    for (var c = 0; c < w.s.length; c++) if (isKanjiChar(w.s[c])) tKanji[w.s[c]] = true;
    var spans = spanIndex(jp, fur), romaji = settings.romaji;

    var wrap = h("div", "jp ex-jp");
    for (var p = 0; p < jp.length;) {
      var sp = spans[p];
      if (sp) {
        var seg = jp.slice(p, p + sp.len), hasTarget = false;
        for (var k = 0; k < seg.length; k++) if (tKanji[seg[k]]) { hasTarget = true; break; }
        if (hasTarget) {                                     // hide: show reading as kana
          wrap.appendChild(document.createTextNode(romaji ? kanaToRomaji(sp.read) : sp.read));
        } else {                                             // keep: kanji with furigana
          var ruby = document.createElement("ruby");
          ruby.appendChild(document.createTextNode(seg));
          var rt = document.createElement("rt"); rt.textContent = sp.read || "";
          ruby.appendChild(rt);
          wrap.appendChild(ruby);
        }
        p += sp.len;
      } else {                                               // single unannotated char
        var ch = jp.charAt(p);
        // never reveal a bare target kanji whose reading we don't have here
        wrap.appendChild(document.createTextNode(tKanji[ch] ? "\u25a1" : ch));
        p += 1;
      }
    }
    return wrap;
  }

  function gradeBtn(label, cls) {
    var b = h("button", "grade " + cls, label);
    var g = cls.indexOf("know") >= 0 ? "know"
          : cls.indexOf("week") >= 0 ? "week"
          : cls.indexOf("good") >= 0 ? "good" : "hard";
    b.onclick = function () { grade(current, g); current = null; step = 0; render(); };
    return b;
  }

  var GLOSS_SHOWN = 3;  // collapse translations beyond this many
  // Render a translation string, showing only the first few senses with a
  // "+N more" toggle when there are many (keeps the answer box compact).
  function glossLine(text, cls) {
    var parts = text.split(/\s*[;,]\s*/).filter(Boolean);
    var el = h("div", cls);
    if (parts.length <= GLOSS_SHOWN) { el.textContent = parts.join(", "); return el; }
    var head = parts.slice(0, GLOSS_SHOWN).join(", ");
    var span = h("span", null, head + " ");
    var btn = h("button", "morebtn", "+" + (parts.length - GLOSS_SHOWN) + " more");
    var open = false;
    btn.onclick = function (e) {
      e.stopPropagation();
      open = !open;
      span.textContent = (open ? parts.join(", ") : head) + " ";
      btn.textContent = open ? "less" : "+" + (parts.length - GLOSS_SHOWN) + " more";
    };
    el.appendChild(span);
    el.appendChild(btn);
    return el;
  }
  function glossEls(w) {
    var box = h("div", "gloss");
    if (w.e) box.appendChild(glossLine(w.e, "en"));
    if (settings.showFinnish && w.f) box.appendChild(glossLine(w.f, "fi"));
    return box;
  }

  // Distinct kanji currently in play on the reading side: every started word
  // that has been quizzed at least once. Unquizzed capacity words sitting in the
  // learning pool (lastQuiz === 0) are excluded, matching the new/learning counts.
  // Once a word advances into writing its reading is already mastered, so it still
  // counts. (The ball's `count` map only holds learned+ words, so it under-counts
  // kanji that are still in the learning stage — hence this state-based scan.)
  function kanjiInUse() {
    var seen = {}, n = 0;
    states.forEach(function (st, idx) {
      if (WORDS[idx]._excluded) return;
      if (st === R_LEARNING && (lastQuiz.get(idx) || 0) === 0) return;
      var k = WORDS[idx]._k;
      for (var i = 0; i < k.length; i++) { if (!seen[k[i]]) { seen[k[i]] = 1; n++; } }
    });
    return n;
  }
  function stat(v, label, cls) {
    var e = h("div", "stat" + (cls ? " " + cls : ""));
    e.appendChild(h("div", "num", "" + v));
    e.appendChild(h("div", "lbl", label));
    return e;
  }

  // ---- backup & restore -----------------------------------------------------
  // Progress lives only in this browser's localStorage, so give the user a way
  // to save it to a file and move/restore it. The file bundles the progress
  // blob plus the cached example sentences.
  function exportBackup() {
    var payload = { app: "jukugo", type: "backup", version: 1,
      exportedAt: new Date().toISOString(), data: null, examples: null };
    try { payload.data = JSON.parse(localStorage.getItem(KEY)); } catch (e) {}
    try { payload.examples = JSON.parse(localStorage.getItem(EXAMPLES_KEY)); } catch (e) {}
    if (!payload.data) { alert("No progress to export yet."); return; }
    var d = new Date();
    var p2 = function (n) { return (n < 10 ? "0" : "") + n; };
    var name = "jukugo-backup-" + d.getFullYear() + "-" + p2(d.getMonth() + 1) + "-" + p2(d.getDate()) + ".json";
    var blob = new Blob([JSON.stringify(payload)], { type: "application/json" });
    var url = URL.createObjectURL(blob);
    var a = document.createElement("a");
    a.href = url; a.download = name;
    document.body.appendChild(a); a.click();
    setTimeout(function () { document.body.removeChild(a); URL.revokeObjectURL(url); }, 0);
  }

  function importBackup(file) {
    var reader = new FileReader();
    reader.onload = function () {
      var obj;
      try { obj = JSON.parse(reader.result); } catch (e) { alert("Not a valid backup file."); return; }
      // accept either a wrapped backup or a bare progress blob
      var appBlob = (obj && obj.data) ? obj.data : obj;
      if (!appBlob || typeof appBlob !== "object" || !appBlob.schemaVersion) {
        alert("This doesn't look like a Jukugo backup."); return;
      }
      if (!confirm("Restore this backup? It will REPLACE the progress currently on this device.")) return;
      try { localStorage.setItem(KEY, JSON.stringify(appBlob)); } catch (e) {}
      if (obj && obj.examples) {
        try { localStorage.setItem(EXAMPLES_KEY, JSON.stringify(obj.examples)); } catch (e) {}
      }
      location.reload();
    };
    reader.readAsText(file);
  }

  // ---- progress view (single, shared; the per-stage counts live in the HUD)
  function renderProgress(view) {
    var hud = $("hud");                 // grab before clearing (innerHTML would detach it)
    view.innerHTML = "";
    // Caption sits above the stat numbers; on this tab the numbers (#hud) live
    // inside the scroll area, so the label and numbers both scroll out of view.
    var chartCap = h("div", "setlbl", "Number of words at each stage now");
    chartCap.style.margin = "4px 2px 8px";
    view.appendChild(chartCap);
    view.appendChild(hud);                             // the numbers, under the caption
    view.appendChild(chart(progress.dailyStages));
    // No colour-code legend: each stage's name is already shown under its number.
    // Kanji taken into use = distinct kanji on the reading side (the write side is
    // always a subset). Label in the shared font; the count big and gold like the
    // stat numbers (gold = the switch/accent colour).
    var kline = h("div");
    kline.style.margin = "12px 2px 4px";
    kline.style.display = "flex";
    kline.style.alignItems = "baseline";
    kline.style.gap = "8px";
    kline.appendChild(h("span", "setlbl", "Kanjis in use now:"));
    var knum = h("span", null, String(kanjiInUse()));
    knum.style.fontSize = "24px";
    knum.style.fontWeight = "800";
    knum.style.lineHeight = "1";
    knum.style.color = "var(--warm)";
    kline.appendChild(knum);
    view.appendChild(kline);

    // --- settings
    view.appendChild(h("h3", null, "Settings"));
    view.appendChild(readingRow());
    view.appendChild(h("div", "sethint",
      "Show the reading as kana or as r\u014dmaji (long vowels marked with macrons, e.g. \u304c\u3063\u3053\u3046 \u2192 gakk\u014d)."));
    view.appendChild(finnishRow());
    view.appendChild(h("div", "sethint",
      "Show Finnish translations alongside English on the cards and example sentences."));
    view.appendChild(speedRow());
    view.appendChild(h("div", "sethint",
      "Value between 1\u201310, 1 is slowest, 10 is fastest."));

    // --- settings: OpenAI key/model for the "Get example sentence" button
    view.appendChild(h("h3", null, "Example sentences (OpenAI)"));
    var keyRow = h("div", "setrow col");
    keyRow.appendChild(h("span", "setlbl", "OpenAI API key"));
    var keyIn = h("input", "setinput");
    keyIn.type = "password";
    keyIn.placeholder = cfg().openaiKey ? "using built-in key (type to override)" : "sk-\u2026";
    keyIn.value = settings.openaiKey || "";
    keyIn.autocomplete = "off"; keyIn.spellcheck = false; keyIn.autocapitalize = "off";
    keyIn.onchange = function () { settings.openaiKey = keyIn.value.trim(); save(); };
    keyRow.appendChild(keyIn);
    view.appendChild(keyRow);

    var modRow = h("div", "setrow col");
    modRow.appendChild(h("span", "setlbl", "Model"));
    var modIn = h("input", "setinput");
    modIn.type = "text"; modIn.placeholder = apiModel();
    modIn.value = settings.openaiModel || "";
    modIn.autocomplete = "off"; modIn.spellcheck = false; modIn.autocapitalize = "off";
    modIn.onchange = function () { settings.openaiModel = modIn.value.trim(); save(); };
    modRow.appendChild(modIn);
    view.appendChild(modRow);

    view.appendChild(h("div", "sethint",
      "Your key is stored only on this device and sent directly to OpenAI (never to any other server). " +
      "Needed for the \u201cGet example sentence\u201d button when running from a file on your phone. " +
      "Default model: " + OPENAI_MODEL_DEFAULT + "."));

    // --- backup & restore
    view.appendChild(h("h3", null, "Backup & restore"));
    var bkRow = h("div", "btnrow");
    var expBtn = h("button", "linkbtn", "Export backup");
    expBtn.onclick = exportBackup;
    var impBtn = h("button", "linkbtn", "Restore backup");
    var fileIn = h("input"); fileIn.type = "file"; fileIn.accept = "application/json,.json";
    fileIn.style.display = "none";
    fileIn.onchange = function () { if (fileIn.files && fileIn.files[0]) importBackup(fileIn.files[0]); };
    impBtn.onclick = function () {
      // Where supported (Chromium), open the picker in the Downloads folder,
      // since that's where the exported backup lands by default. Elsewhere fall
      // back to the normal file input (browser chooses the starting folder).
      if (window.showOpenFilePicker) {
        window.showOpenFilePicker({
          startIn: "downloads", multiple: false,
          types: [{ description: "Jukugo backup", accept: { "application/json": [".json"] } }]
        }).then(function (hs) { return hs[0].getFile(); })
          .then(function (f) { importBackup(f); })
          .catch(function () {});   // user cancelled
      } else {
        fileIn.click();
      }
    };
    bkRow.appendChild(expBtn); bkRow.appendChild(impBtn); bkRow.appendChild(fileIn);
    view.appendChild(bkRow);
    view.appendChild(h("div", "sethint",
      "Export saves ALL your progress to a file you can keep or move to another device. " +
      "Restore replaces the progress on this device with a backup file. " +
      "Do this regularly \u2014 progress is stored only in this browser and can be lost if its data is cleared."));

    // --- how to play (same instructions as the welcome screen)
    view.appendChild(h("h3", null, "How to play"));
    var how = h("div", "howto");
    how.innerHTML = howToPlayHTML();
    view.appendChild(how);

    view.appendChild(h("div", "ver", "Jukugo v" + VERSION));
  }

  // The five stage series and their colours (must match the HUD / styles.css).
  var STAGE_SERIES = [
    { key: "rl", label: "new", color: "#868e96" },
    { key: "rd", label: "read learning", color: "#4d79cc" },
    { key: "rm", label: "read mastered", color: "#46afe3" },
    { key: "wl", label: "write learning", color: "#22b8cf" },
    { key: "wd", label: "write quizz next day", color: "#12b886" },
    { key: "ww", label: "write quizz next week", color: "#20c997" },
    { key: "wm", label: "mastered", color: "#3dbf56" }
  ];

  function readingRow() {
    var row = h("div", "setrow");
    row.appendChild(h("span", "setlbl", "Reading display"));
    var seg = h("div", "seg");
    var hira = h("button", "segbtn", "Hiragana");
    var roma = h("button", "segbtn", "R\u014dmaji");
    function refresh() {
      hira.className = "segbtn" + (settings.romaji ? "" : " on");
      roma.className = "segbtn" + (settings.romaji ? " on" : "");
    }
    hira.onclick = function () { if (settings.romaji) { settings.romaji = false; save(); refresh(); render(); } };
    roma.onclick = function () { if (!settings.romaji) { settings.romaji = true; save(); refresh(); render(); } };
    refresh();
    seg.appendChild(hira); seg.appendChild(roma);
    row.appendChild(seg);
    return row;
  }
  function finnishRow() {
    var row = h("div", "setrow");
    row.appendChild(h("span", "setlbl", "Finnish translations"));
    var seg = h("div", "seg");
    var off = h("button", "segbtn", "Off");
    var on = h("button", "segbtn", "On");
    function refresh() {
      off.className = "segbtn" + (settings.showFinnish ? "" : " on");
      on.className = "segbtn" + (settings.showFinnish ? " on" : "");
    }
    off.onclick = function () { if (settings.showFinnish) { settings.showFinnish = false; save(); refresh(); render(); } };
    on.onclick = function () { if (!settings.showFinnish) { settings.showFinnish = true; save(); refresh(); render(); } };
    refresh();
    seg.appendChild(off); seg.appendChild(on);
    row.appendChild(seg);
    return row;
  }
  function speedRow() {
    var row = h("div", "setrow");
    row.appendChild(h("span", "setlbl", "Learning speed"));
    var ctl = h("div", "stepper");
    var minus = h("button", "stepbtn", "\u2212");
    var val = h("span", "setval", "" + learningSpeed());
    var plus = h("button", "stepbtn", "+");
    minus.onclick = function () { setSpeed(learningSpeed() - 1); };
    plus.onclick = function () { setSpeed(learningSpeed() + 1); };
    ctl.appendChild(minus); ctl.appendChild(val); ctl.appendChild(plus);
    row.appendChild(ctl);
    return row;
  }
  function setSpeed(n) {
    n = Math.max(SPEED_MIN, Math.min(SPEED_MAX, n | 0));
    if (n === learningSpeed()) return;
    settings.learningSpeed = n;
    // Lowering the speed never drops words already in progress; it only throttles
    // the intake of new words until the active count falls back below the cap.
    save();
    render();
  }
  // Multi-line chart: one coloured line per stage over the days played. Each
  // day's value is the end-of-day snapshot recorded in progress.dailyStages.
  function chart(dailyStages) {
    var days = Object.keys(dailyStages).sort();
    var wpx = 320, hpx = 170, pad = 24;
    var svgNS = "http://www.w3.org/2000/svg";
    var svg = document.createElementNS(svgNS, "svg");
    svg.setAttribute("viewBox", "0 0 " + wpx + " " + hpx);
    svg.setAttribute("class", "chart");
    if (!days.length) {
      var t = document.createElementNS(svgNS, "text");
      t.setAttribute("x", 12); t.setAttribute("y", 24);
      t.textContent = "No data yet - play to grow the curves."; t.setAttribute("fill", "#888");
      svg.appendChild(t); return svg;
    }
    var max = 1;
    days.forEach(function (d) {
      STAGE_SERIES.forEach(function (s) { var v = dailyStages[d][s.key] || 0; if (v > max) max = v; });
    });
    var n = days.length;
    var x = function (i) { return pad + (n === 1 ? (wpx - 2 * pad) / 2 : i * (wpx - 2 * pad) / (n - 1)); };
    var y = function (v) { return hpx - pad - v / max * (hpx - 2 * pad); };
    STAGE_SERIES.forEach(function (s) {
      var pts = days.map(function (d, i) { return x(i) + "," + y(dailyStages[d][s.key] || 0); }).join(" ");
      var poly = document.createElementNS(svgNS, "polyline");
      poly.setAttribute("points", pts); poly.setAttribute("fill", "none");
      poly.setAttribute("stroke", s.color); poly.setAttribute("stroke-width", "2.5");
      poly.setAttribute("stroke-linejoin", "round"); poly.setAttribute("stroke-linecap", "round");
      svg.appendChild(poly);
      days.forEach(function (d, i) {
        var c = document.createElementNS(svgNS, "circle");
        c.setAttribute("cx", x(i)); c.setAttribute("cy", y(dailyStages[d][s.key] || 0));
        c.setAttribute("r", 2.5); c.setAttribute("fill", s.color); svg.appendChild(c);
      });
    });
    return svg;
  }

  // ---- top-bar view switching: Read | Write | Progress
  var currentTab = "play";               // "play" (read/write card) | "progress"
  function setMode(m) {                   // enter Read or Write
    currentTab = "play";
    if (activeMode !== m) { activeMode = m; current = null; step = 0; queue = []; ball().initIfEmpty(); }
    sessionPaused[m] = false;   // re-entering a mode resumes it
    save(); render();
  }
  function showProgress() { currentTab = "progress"; render(); }

  // Shared how-to-play markup (static, trusted). Used by the welcome overlay and
  // shown inline on the Settings page.
  function howToPlayHTML() {
    return '' +
      '<div class="tag">Learn common Japanese words \u2014 first to read them, then to write them.</div>' +
      '<ol>' +
        '<li>See a word and recall it, then tap <b>Show answer</b>. Now say how well you knew it \u2014 ' +
          'your choice moves the word to a level and sets when it returns. ' +
          'The <b>button colour is the level</b> the word moves to:' +
          '<div class="choices">' +
            '<div class="choice"><span class="chip2" style="background:#868e96">Keep quizzing</span>' +
              '<span>didn\u2019t know it \u2014 stays at <b>learning</b>, comes back right away</span></div>' +
            '<div class="choice"><span class="chip2" style="background:#4d79cc">Ask again tomorrow</span>' +
              '<span>knew it \u2014 up to <b>learned</b>, returns in about a day</span></div>' +
            '<div class="choice"><span class="chip2" style="background:#46afe3">Ask again next month</span>' +
              '<span>knew it well \u2014 up to <b>mastered</b>, returns in about 4 weeks</span></div>' +
          '</div>' +
        '</li>' +
        '<li>Answering well climbs the level ladder; <b>Keep quizzing</b> drops a word back to learning:' +
          '<div class="flow">' +
            '<span class="chip2" style="background:#868e96">learning</span>' +
            '<span class="arrow">\u2192</span>' +
            '<span class="chip2" style="background:#4d79cc">learned</span>' +
            '<span class="arrow">\u2192</span>' +
            '<span class="chip2" style="background:#46afe3">mastered</span>' +
            '<span class="arrow">\u2192</span>' +
            '<span class="chip2" style="background:#12b886">write learned</span>' +
            '<span class="arrow">\u2192</span>' +
            '<span class="chip2" style="background:#3dbf56">write mastered</span>' +
          '</div>' +
          'Even <b>mastered</b> words come back about once a month so you don\u2019t forget them.' +
        '</li>' +
        '<li>Use the top bar to switch <b>Read</b> / <b>Write</b> / <b>Settings</b>. In writing the same ' +
          'three choices move a word through the two write levels (teal \u2192 green); ' +
          'writing unlocks once a word is <b>mastered</b> in reading.</li>' +
      '</ol>' +
      '<div class="tip">Tip: back up your progress from <b>Settings \u2192 Backup &amp; restore</b>.</div>';
  }

  function closeIntro() { var p = $("intro"); if (p && p.parentNode) p.parentNode.removeChild(p); }

  // Welcome overlay; shown on every launch. Kept light: a short lead plus a
  // primary "Start learning" and a secondary "Show instructions" that opens
  // the full how-to view.
  function showIntro() {
    closeIntro();
    var o = document.createElement("div");
    o.id = "intro"; o.className = "intro intro-welcome";
    o.innerHTML = '<h1>Jukugo</h1>' +
      '<p class="introlead">Learn to read and write the most common Japanese words, ' +
        'a few at a time.</p>' +
      '<button class="startbtn" id="introStart">Start learning</button>' +
      '<button class="ghostbtn" id="introHow">Show instructions</button>';
    document.body.appendChild(o);
    $("introStart").onclick = closeIntro;
    $("introHow").onclick = function () { showInstructions(); };
  }

  // Full how-to view, reachable from the welcome overlay.
  function showInstructions() {
    closeIntro();
    var o = document.createElement("div");
    o.id = "intro"; o.className = "intro";
    o.innerHTML = '<h1>How it works</h1>' +
      '<div class="howto">' + howToPlayHTML() + '</div>' +
      '<button class="startbtn" id="introStart">Start learning</button>';
    document.body.appendChild(o);
    $("introStart").onclick = closeIntro;
  }

  // ------------------------------------------------------------------- boot
  function boot() {
    console.log("Jukugo version " + VERSION);
    load();
    loadExamples();
    // Ask the browser to keep our data (reduces the chance of eviction). Granted
    // more readily once the app is installed to the home screen. Best-effort.
    try { if (navigator.storage && navigator.storage.persist) navigator.storage.persist(); } catch (e) {}
    balls.recognition.initIfEmpty();
    balls.production.initIfEmpty();
    save();

    $("modeRead").onclick = function () { setMode("recognition"); };
    $("modeWrite").onclick = function () { setMode("production"); };
    $("modeProgress").onclick = function () { showProgress(); };

    render();
    showIntro();   // shown on every launch
  }

  if (typeof document !== "undefined" && document.getElementById) {
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
    else boot();
  }

  // Headless test hook (Node): exposes engine internals without booting the UI.
  if (typeof module !== "undefined" && module.exports) {
    module.exports = {
      Ball: Ball, WORDS: WORDS, SEED: SEED, balls: balls,
      setActive: function (m) { activeMode = m; },
      stateOf: function (idx) { return states.get(idx); },
      ball: ball, buildRound: buildRound, nextCard: nextCard, grade: grade,
      getQueue: function () { return queue; }, load: load, save: save,
      kanaToRomaji: kanaToRomaji, states: states, lastQuiz: lastQuiz,
      stageCounts: stageCounts, dueCounts: dueCounts, settings: settings,
      dueAt: dueAt, getDailyQuiz: function () { return dailyQuiz; },
      masteredDailyLimit: masteredDailyLimit, weeklyDailyLimit: weeklyDailyLimit,
      reviewsAtContinue: reviewsAtContinue, startContinue: startContinue,
      continuePossible: continuePossible, climbTarget: climbTarget,
      newRoom: newRoom, divOf: divOf,
      isPaused: function () { return sessionPaused[activeMode]; },
      setPaused: function (v) { sessionPaused[activeMode] = v; }
    };
  }
})();
