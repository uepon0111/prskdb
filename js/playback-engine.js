/*
 * PlaybackEngine for Sekai Music DB.
 *
 * Design invariants (see docs/playback-design.md):
 * - Exactly one audible <audio> element is reused for every track and view.
 *   Optional preloader elements (up to three tracks ahead) are muted and
 *   are never played; they only warm the HTTP cache and probe whether the
 *   upcoming tracks are fetchable from the primary or fallback source.
 * - Track transitions are synchronous: in the `ended` handler (and in user
 *   gesture handlers) we assign `audio.src` and call `audio.play()` before
 *   any metadata, DOM, persistence or speech work happens. Nothing waits
 *   for loadedmetadata, timers, fetches or speech synthesis.
 * - The queue is a snapshot. Filtering, sorting or editing a playlist does
 *   not change what plays next; only an explicit new queue does.
 * - User intent (intent) is tracked separately from the element state, and
 *   a generation counter invalidates stale play() promises and events, so
 *   pausing during load can never be undone by a late callback.
 *
 * This file has no DOM, UI-text or localStorage dependencies. Everything
 * platform specific is injected, which keeps it unit-testable in Node.
 */
(function (global) {
    'use strict';

    var STALL_TIMEOUT_MS = 20000;
    var MAX_STALL_RECOVERIES = 2;
    var MAX_CONSECUTIVE_FAILURES = 5;
    var POSITION_STATE_INTERVAL_MS = 5000;
    var PERSIST_INTERVAL_MS = 10000;
    // Resume-after-background-pause recovery. A media element that was
    // paused while the page was hidden (or for a long time) can report
    // "playing" while producing no sound; re-establishing it with load()
    // before the synchronous play() avoids that state. If a resume still
    // shows no progress shortly afterwards, recover once early instead of
    // waiting for the full stall timeout.
    var PRELOAD_AHEAD = 3;
    var SKIP_NOTICE_THRESHOLD = 3;
    var RESUME_RELOAD_PAUSE_MS = 30000;
    var RESUME_CHECK_MS = 5000;
    var MAX_RESUME_RECOVERIES = 1;

    function shuffleInPlace(items, rng) {
        for (var i = items.length - 1; i > 0; i--) {
            var j = Math.floor(rng() * (i + 1));
            if (j < 0) j = 0;
            if (j > i) j = i;
            var tmp = items[i];
            items[i] = items[j];
            items[j] = tmp;
        }
        return items;
    }

    /*
     * Build the play order (array of queue indexes).
     * Shuffle: the current track stays first and the rest is shuffled once,
     * up front, so the next track is always known and prefetchable, and
     * "previous" walks back through the order that was actually heard.
     */
    function buildOrder(length, currentIndex, shuffle, rng) {
        var order = [];
        var i;
        if (!Number.isFinite(length) || length <= 0) return order;
        var current = Number.isFinite(currentIndex) ? Math.trunc(currentIndex) : 0;
        if (current < 0 || current >= length) current = 0;
        if (!shuffle) {
            for (i = 0; i < length; i++) order.push(i);
            return order;
        }
        var rest = [];
        for (i = 0; i < length; i++) {
            if (i !== current) rest.push(i);
        }
        shuffleInPlace(rest, typeof rng === 'function' ? rng : Math.random);
        order.push(current);
        return order.concat(rest);
    }

    /*
     * Next position within `order`, or -1 when playback should stop.
     * Automatic advance honours repeat-one by staying on the same position;
     * manual next always moves to another track when one exists.
     */
    function nextOrderPosition(orderPos, length, repeatMode, auto) {
        if (!Number.isFinite(length) || length <= 0) return -1;
        if (auto && repeatMode === 'one') return orderPos;
        if (orderPos + 1 < length) return orderPos + 1;
        if (repeatMode === 'all') return 0;
        return -1;
    }

    function isFiniteNumber(value) {
        return typeof value === 'number' && Number.isFinite(value);
    }

    // Never seek exactly to the end for a start offset / pending seek: a
    // short track with silence-skip would otherwise end immediately.
    function clampSeekTarget(target, duration) {
        var value = Math.max(0, target);
        if (isFiniteNumber(duration) && duration > 0) {
            value = Math.min(value, Math.max(0, duration - 0.25));
        }
        return value;
    }

    function PlaybackEngine(options) {
        options = options || {};
        this._onEvent = typeof options.onEvent === 'function' ? options.onEvent : function () {};
        this._onNotice = typeof options.onNotice === 'function' ? options.onNotice : function () {};
        this._now = typeof options.now === 'function' ? options.now : function () { return Date.now(); };
        this._rng = typeof options.rng === 'function' ? options.rng : Math.random;
        this._getStartOffset = typeof options.getStartOffset === 'function'
            ? options.getStartOffset
            : function () { return 0; };
        this._setInterval = typeof options.setInterval === 'function'
            ? options.setInterval
            : (typeof global.setInterval === 'function' ? global.setInterval.bind(global) : null);
        this._clearInterval = typeof options.clearInterval === 'function'
            ? options.clearInterval
            : (typeof global.clearInterval === 'function' ? global.clearInterval.bind(global) : null);
        this._createPreloader = typeof options.createPreloader === 'function' ? options.createPreloader : null;
        this._mediaSession = options.mediaSession || null;
        this._MediaMetadata = options.MediaMetadata
            || (typeof global.MediaMetadata === 'function' ? global.MediaMetadata : null);
        this._audioSession = options.audioSession || null;
        this._isVisible = typeof options.isVisible === 'function'
            ? options.isVisible
            : function () { return true; };

        var audio = options.audio || null;
        if (!audio) {
            if (typeof global.Audio !== 'function') {
                throw new Error('PlaybackEngine: no audio element provided and Audio is unavailable');
            }
            audio = new global.Audio();
        }
        this.audio = audio;
        try { this.audio.preload = 'auto'; } catch (e) { /* ignore */ }
        try { this.audio.playsInline = true; } catch (e) { /* ignore */ }

        this._preloadAhead = Number.isFinite(options.preloadAhead)
            ? Math.max(0, Math.trunc(options.preloadAhead))
            : PRELOAD_AHEAD;
        this._preloadAssignments = [];
        this._updatingPrefetch = false;
        this._prefetchUpdatePending = false;
        // Per-queue-index fetch state for the primary/fallback sources:
        // index -> { primary: 'unknown'|'ready'|'failed', fallback: ... }
        this._sourceState = new Map();
        this._currentSource = 'primary';
        this._attemptSources = ['primary'];
        this._attemptIndex = 0;
        this._consecutiveSkips = 0;
        this._skipNoticeSent = false;

        this.intent = 'idle';   // idle | playing | paused
        this.status = 'idle';   // idle | loading | playing | paused | buffering | blocked | ended | error
        this.queue = [];
        this.order = [];
        this.orderPos = -1;
        this.currentIndex = -1;
        this.sourcePlaylistId = null;
        this.shuffle = !!options.shuffle;
        this.repeatMode = ['none', 'all', 'one'].indexOf(options.repeatMode) >= 0
            ? options.repeatMode
            : 'none';

        this.generation = 0;
        this.activationId = 0;
        this._retryCount = 0;
        this._stallRecoveries = 0;
        this._consecutiveFailures = 0;
        this._pendingSeek = null;
        this._pendingPlayGeneration = -1;
        this._suppressErrorUntil = 0;
        this._lastProgressAt = this._now();
        this._lastProgressPosition = 0;
        this._lastPositionStateAt = 0;
        this._lastPersistAt = 0;
        this._watchdogTimer = null;
        this._pausedAt = null;
        this._resumeCheck = null;

        this._boundHandlers = {
            play: this._handlePlayEvent.bind(this),
            playing: this._handlePlayingEvent.bind(this),
            pause: this._handlePauseEvent.bind(this),
            ended: this._handleEndedEvent.bind(this),
            error: this._handleErrorEvent.bind(this),
            waiting: this._handleWaitingEvent.bind(this),
            stalled: this._handleWaitingEvent.bind(this),
            canplay: this._handleCanPlayEvent.bind(this),
            loadedmetadata: this._handleLoadedMetadataEvent.bind(this),
            seeked: this._handleSeekedEvent.bind(this),
            ratechange: this._handleRateChangeEvent.bind(this),
            timeupdate: this._handleTimeUpdateEvent.bind(this)
        };
        if (typeof this.audio.addEventListener === 'function') {
            for (var name in this._boundHandlers) {
                if (Object.prototype.hasOwnProperty.call(this._boundHandlers, name)) {
                    this.audio.addEventListener(name, this._boundHandlers[name]);
                }
            }
        }

        this._registerMediaSessionHandlers();
    }

    Object.defineProperty(PlaybackEngine.prototype, 'currentEntry', {
        get: function () {
            if (this.currentIndex < 0 || this.currentIndex >= this.queue.length) return null;
            return this.queue[this.currentIndex];
        }
    });

    Object.defineProperty(PlaybackEngine.prototype, 'state', {
        get: function () {
            return {
                intent: this.intent,
                status: this.status,
                queueLength: this.queue.length,
                currentIndex: this.currentIndex,
                orderPos: this.orderPos,
                sourcePlaylistId: this.sourcePlaylistId,
                shuffle: this.shuffle,
                repeatMode: this.repeatMode,
                generation: this.generation,
                activationId: this.activationId,
                consecutiveFailures: this._consecutiveFailures,
                consecutiveSkips: this._consecutiveSkips,
                currentSource: this._currentSource
            };
        }
    });

    PlaybackEngine.prototype._emit = function (type, detail) {
        var payload = detail || {};
        payload.state = this.state;
        payload.entry = this.currentEntry;
        try {
            this._onEvent(type, payload);
        } catch (e) {
            /* A broken UI/speech hook must never break playback. */
        }
    };

    PlaybackEngine.prototype._notice = function (code, detail) {
        try {
            this._onNotice(code, detail || {});
        } catch (e) { /* ignore */ }
    };

    /* ----------------------------------------------------- source state */

    PlaybackEngine.prototype._sourceStateFor = function (index) {
        var state = this._sourceState.get(index);
        if (!state) {
            state = { primary: 'unknown', fallback: 'unknown' };
            this._sourceState.set(index, state);
        }
        return state;
    };

    PlaybackEngine.prototype._entrySourceUrl = function (entry, source) {
        if (!entry) return '';
        return source === 'fallback' ? (entry.fallbackUrl || '') : (entry.url || '');
    };

    // Record a source outcome for an entry and for any duplicate queue
    // entries pointing at the same URL (same track listed twice).
    PlaybackEngine.prototype._markSource = function (index, source, outcome) {
        var entry = this.queue[index];
        var url = this._entrySourceUrl(entry, source);
        for (var i = 0; i < this.queue.length; i++) {
            if (i === index || (url && this._entrySourceUrl(this.queue[i], source) === url)) {
                this._sourceStateFor(i)[source] = outcome;
            }
        }
    };

    PlaybackEngine.prototype._isEntryUnavailable = function (index) {
        var entry = this.queue[index];
        if (!entry) return true;
        var state = this._sourceStateFor(index);
        if (state.primary !== 'failed') return false;
        return !entry.fallbackUrl || state.fallback === 'failed';
    };

    PlaybackEngine.prototype._chooseSource = function (index, entry) {
        var state = this._sourceStateFor(index);
        if (state.primary !== 'failed') return 'primary';
        if (entry && entry.fallbackUrl && state.fallback !== 'failed') return 'fallback';
        return 'primary';
    };

    // Ordered source attempts for one activation of the current entry.
    // With a usable fallback the sequence is primary -> fallback (or just
    // fallback when the primary is already known to fail); without one it
    // keeps the historical same-URL single retry.
    PlaybackEngine.prototype._beginAttempts = function (index, entry, chosen) {
        var state = this._sourceStateFor(index);
        var attempts = [chosen];
        if (chosen === 'primary') {
            if (entry && entry.fallbackUrl && state.fallback !== 'failed') {
                attempts.push('fallback');
            } else {
                attempts.push('primary');
            }
        } else if (state.primary !== 'failed') {
            attempts.push('primary');
        }
        this._attemptSources = attempts;
        this._attemptIndex = 0;
        this._currentSource = chosen;
    };

    PlaybackEngine.prototype._noteSkips = function (count) {
        if (!count || count <= 0) return;
        this._consecutiveSkips += count;
        if (this._consecutiveSkips >= SKIP_NOTICE_THRESHOLD && !this._skipNoticeSent) {
            this._skipNoticeSent = true;
            this._notice('consecutive-skips', {
                entry: this.currentEntry,
                consecutiveSkips: this._consecutiveSkips
            });
        }
    };

    PlaybackEngine.prototype._resetSkipStreak = function () {
        this._consecutiveSkips = 0;
        this._skipNoticeSent = false;
    };

    PlaybackEngine.prototype._snapshot = function () {
        var entry = this.currentEntry;
        if (!entry) return null;
        var position = this._pendingSeek;
        if (!isFiniteNumber(position)) {
            position = isFiniteNumber(this.audio.currentTime) ? this.audio.currentTime : 0;
        }
        return {
            sourcePlaylistId: this.sourcePlaylistId,
            entryKey: entry.key != null ? String(entry.key) : null,
            musicId: entry.musicId != null ? entry.musicId : null,
            vocalKey: entry.vocalKey != null ? entry.vocalKey : null,
            position: Math.max(0, position)
        };
    };

    PlaybackEngine.prototype.persistNow = function () {
        this._lastPersistAt = this._now();
        this._emit('persist', { snapshot: this._snapshot() });
    };

    /* ---------------------------------------------------------- queue */

    PlaybackEngine.prototype._isActivelyPlaying = function () {
        return this.intent === 'playing'
            && (this.status === 'loading' || this.status === 'playing' || this.status === 'buffering');
    };

    // Post-play() synchronization shared by activation, resume and restart.
    // Emit/persist ordering stays at each call site.
    PlaybackEngine.prototype._syncAfterPlay = function () {
        this._updateMetadata();
        this._syncPlaybackState();
        this._updatePrefetch();
        this._syncWatchdog();
    };

    PlaybackEngine.prototype.setQueue = function (entries, startIndex, opts) {
        opts = opts || {};
        var list = Array.isArray(entries) ? entries : [];
        var start = Number.isFinite(startIndex) ? Math.trunc(startIndex) : 0;
        var startEntry = list[start];
        if (!startEntry || !startEntry.url) return false;

        var filtered = [];
        var filteredStart = -1;
        for (var i = 0; i < list.length; i++) {
            var entry = list[i];
            if (!entry || !entry.url) continue;
            if (i === start) filteredStart = filtered.length;
            filtered.push(entry);
        }
        if (filteredStart < 0) return false;

        this.queue = filtered;
        // A new snapshot starts with fresh fetch knowledge and skip streak.
        this._sourceState = new Map();
        this._resetSkipStreak();
        this.sourcePlaylistId = opts.sourcePlaylistId != null ? opts.sourcePlaylistId : null;
        this.order = buildOrder(filtered.length, filteredStart, this.shuffle, this._rng);
        var orderPos = this.order.indexOf(filteredStart);
        this._activate(orderPos, {
            autoplay: !!opts.autoplay,
            userInitiated: !!opts.userInitiated,
            startAt: isFiniteNumber(opts.startAt) ? opts.startAt : null,
            reason: opts.reason || 'set-queue'
        });
        return true;
    };

    PlaybackEngine.prototype.restore = function (entries, startIndex, opts) {
        opts = opts || {};
        try { this.audio.preload = 'metadata'; } catch (e) { /* ignore */ }
        return this.setQueue(entries, startIndex, {
            sourcePlaylistId: opts.sourcePlaylistId,
            autoplay: false,
            userInitiated: false,
            startAt: isFiniteNumber(opts.position) ? opts.position : 0,
            reason: 'restore'
        });
    };

    /*
     * Upcoming playable positions in automatic-advance order, skipping
     * entries already known to be unfetchable from both sources. Repeat-one
     * advances to the current track, so there is nothing upcoming.
     */
    PlaybackEngine.prototype._upcomingPositions = function (limit) {
        var result = [];
        if (this.repeatMode === 'one' || this.order.length === 0) return result;
        var seen = new Set();
        var pos = this.orderPos;
        for (var step = 0; step < this.order.length && result.length < limit; step++) {
            pos = nextOrderPosition(pos, this.order.length, this.repeatMode, true);
            if (pos < 0) break;
            var index = this.order[pos];
            if (index === this.currentIndex || seen.has(index)) break;
            seen.add(index);
            if (this._isEntryUnavailable(index)) continue;
            result.push({ pos: pos, index: index, entry: this.queue[index] });
        }
        return result;
    };

    PlaybackEngine.prototype.peekUpcomingEntries = function (count) {
        var limit = Number.isFinite(count) ? Math.max(0, Math.trunc(count)) : this._preloadAhead;
        return this._upcomingPositions(limit).map(function (item) { return item.entry; });
    };

    PlaybackEngine.prototype.peekNextEntry = function (opts) {
        var auto = !opts || opts.auto !== false;
        if (!auto) {
            var pos = nextOrderPosition(this.orderPos, this.order.length, this.repeatMode, false);
            if (pos < 0) return null;
            return this.queue[this.order[pos]] || null;
        }
        var upcoming = this.peekUpcomingEntries(1);
        return upcoming.length ? upcoming[0] : null;
    };

    /*
     * Find the next position to activate, synchronously skipping entries
     * known to be unfetchable. Returns { pos, skipped } or null when no
     * playable position remains (skipped still reports how many known-bad
     * entries were passed). allowSelfWrap permits wrapping back to the
     * current entry when it is the only playable one (repeat-all).
     */
    PlaybackEngine.prototype._findNextPlayable = function (auto, allowSelfWrap) {
        var skipped = 0;
        var seen = new Set();
        var pos = this.orderPos;
        for (var step = 0; step < this.order.length; step++) {
            pos = nextOrderPosition(pos, this.order.length, this.repeatMode, auto);
            if (pos < 0) return { pos: -1, skipped: skipped };
            if (seen.has(pos)) return { pos: -1, skipped: skipped };
            seen.add(pos);
            var index = this.order[pos];
            if (index === this.currentIndex) {
                if (allowSelfWrap && !this._isEntryUnavailable(index)) {
                    return { pos: pos, skipped: skipped };
                }
                return { pos: -1, skipped: skipped };
            }
            if (this._isEntryUnavailable(index)) {
                skipped++;
                continue;
            }
            return { pos: pos, skipped: skipped };
        }
        return { pos: -1, skipped: skipped };
    };

    PlaybackEngine.prototype._activate = function (orderPos, opts) {
        opts = opts || {};
        if (orderPos < 0 || orderPos >= this.order.length) return false;
        var entry = this.queue[this.order[orderPos]];
        if (!entry || !entry.url) return false;

        this.generation++;
        this.activationId++;
        var generation = this.generation;
        this.orderPos = orderPos;
        this.currentIndex = this.order[orderPos];
        this._retryCount = 0;
        this._stallRecoveries = 0;
        this._suppressErrorUntil = 0;
        this._pausedAt = opts.autoplay ? null : this._now();
        this._resumeCheck = null;

        var startAt = isFiniteNumber(opts.startAt)
            ? Math.max(0, opts.startAt)
            : Math.max(0, Number(this._getStartOffset(entry)) || 0);
        this._pendingSeek = startAt > 0 ? startAt : null;
        this._lastProgressAt = this._now();
        this._lastProgressPosition = startAt;

        this.intent = opts.autoplay ? 'playing' : 'paused';
        this.status = opts.autoplay ? 'loading' : 'paused';

        // Source choice is a pure lookup of already-known fetch state;
        // it never waits on the network.
        var source = this._chooseSource(this.currentIndex, entry);
        this._beginAttempts(this.currentIndex, entry, source);
        var url = this._entrySourceUrl(entry, source);

        /*
         * Critical section: src assignment and play() happen synchronously,
         * before metadata/UI/speech/persistence work below. Do not insert
         * awaits, timers or DOM work above this point.
         */
        if (this.audio.src !== url) {
            this.audio.src = url;
            if (startAt > 0) {
                try { this.audio.currentTime = clampSeekTarget(startAt, this.audio.duration); } catch (e) { /* pendingSeek covers it */ }
            }
        } else {
            try { this.audio.currentTime = clampSeekTarget(startAt, this.audio.duration); } catch (e) { /* ignore */ }
            if (startAt === 0) this._pendingSeek = null;
        }
        if (opts.autoplay) {
            this._callPlay(generation);
        } else {
            try { this.audio.pause(); } catch (e) { /* ignore */ }
        }

        this._syncAfterPlay();
        this._emit('track', {
            reason: opts.reason || 'activate',
            userInitiated: !!opts.userInitiated,
            autoplay: !!opts.autoplay
        });
        this._emit('state', {});
        this.persistNow();
        return true;
    };

    /* ------------------------------------------------------- playback */

    PlaybackEngine.prototype._configureAudioSession = function () {
        if (!this._audioSession) return;
        try {
            // Re-assert on every play(): the OS can reset the session type
            // after an interruption/background pause, and a non-playback
            // session is silenced by the hardware silent switch on iOS.
            if (this._audioSession.type !== 'playback') {
                this._audioSession.type = 'playback';
            }
        } catch (e) { /* unsupported: the <audio> element still works */ }
    };

    PlaybackEngine.prototype._callPlay = function (generation) {
        this._configureAudioSession();
        try { this.audio.preload = 'auto'; } catch (e) { /* ignore */ }
        // Defensive: nothing in the app mutes the audible element, but an
        // externally altered muted/volume must not survive a resume.
        try { if (this.audio.muted) this.audio.muted = false; } catch (e) { /* ignore */ }
        try { if (this.audio.volume !== 1) this.audio.volume = 1; } catch (e) { /* ignore */ }
        this._pendingPlayGeneration = generation;
        var result;
        try {
            result = this.audio.play();
        } catch (error) {
            this._pendingPlayGeneration = -1;
            this._handleFailure(error, generation);
            return;
        }
        if (result && typeof result.then === 'function') {
            var self = this;
            result.then(function () {
                if (self._pendingPlayGeneration === generation) {
                    self._pendingPlayGeneration = -1;
                }
                if (generation !== self.generation || self.intent !== 'playing') return;
                if (self.status === 'loading' && !self.audio.paused) {
                    self.status = self.audio.readyState >= 3 ? 'playing' : 'loading';
                    self._syncPlaybackState();
                    self._emit('state', {});
                }
            }, function (error) {
                if (self._pendingPlayGeneration === generation) {
                    self._pendingPlayGeneration = -1;
                }
                self._handleFailure(error, generation);
            });
        } else {
            this._pendingPlayGeneration = -1;
        }
    };

    PlaybackEngine.prototype.play = function (userInitiated) {
        var entry = this.currentEntry;
        if (!entry) return false;
        if (this._isActivelyPlaying()) {
            return true;
        }
        var wasEnded = this.audio.ended || this.status === 'ended';
        var retryFromError = this.status === 'error';
        if (retryFromError || this.status === 'blocked') {
            // An explicit user retry starts with a fresh failure budget.
            // After a source error it also re-tries the primary source;
            // after an autoplay block the chosen source is kept as-is.
            this._retryCount = 0;
            this._consecutiveFailures = 0;
            this._stallRecoveries = 0;
            if (retryFromError) {
                this._sourceState.delete(this.currentIndex);
                this._beginAttempts(this.currentIndex, entry, 'primary');
            }
        } else if (wasEnded) {
            this._beginAttempts(this.currentIndex, entry, this._currentSource);
        }
        var now = this._now();
        var pausedForMs = this._pausedAt == null ? null : now - this._pausedAt;
        var pageHidden = false;
        try { pageHidden = !this._isVisible(); } catch (e) { pageHidden = false; }
        var resumePosition = isFiniteNumber(this._pendingSeek)
            ? this._pendingSeek
            : (isFiniteNumber(this.audio.currentTime) ? this.audio.currentTime : 0);
        // Reload before resuming when the pause happened in the background
        // (resume is requested while hidden, e.g. from the lock screen) or
        // lasted a long time. Ordinary short foreground resumes keep the
        // buffered element untouched.
        var reloadBeforeResume = !wasEnded && !!this.audio.src &&
            (pageHidden || (pausedForMs != null && pausedForMs >= RESUME_RELOAD_PAUSE_MS));

        this.generation++;
        var generation = this.generation;
        this.intent = 'playing';
        this.status = 'loading';
        this._pausedAt = null;
        this._lastProgressAt = now;
        this._lastProgressPosition = resumePosition;
        this._resumeCheck = {
            deadline: now + RESUME_CHECK_MS,
            baselinePosition: resumePosition,
            recoveries: 0
        };

        if (wasEnded) {
            var startAt = Math.max(0, Number(this._getStartOffset(entry)) || 0);
            this._pendingSeek = startAt > 0 ? startAt : null;
            this._resumeCheck.baselinePosition = startAt;
            try { this.audio.currentTime = clampSeekTarget(startAt, this.audio.duration); } catch (e) { /* ignore */ }
        }
        var currentUrl = this._entrySourceUrl(entry, this._currentSource);
        if (retryFromError && currentUrl && this.audio.src !== currentUrl) {
            this.audio.src = currentUrl;
            if (resumePosition > 0) {
                this._pendingSeek = resumePosition;
                try {
                    this.audio.currentTime = clampSeekTarget(resumePosition, this.audio.duration);
                } catch (e) { /* pendingSeek applies on loadedmetadata */ }
            }
        } else if (!this.audio.src && currentUrl) {
            this.audio.src = currentUrl;
        } else if (reloadBeforeResume) {
            this._pendingSeek = resumePosition > 0 ? resumePosition : this._pendingSeek;
            try {
                if (typeof this.audio.load === 'function') this.audio.load();
            } catch (e) { /* ignore */ }
            if (resumePosition > 0) {
                try {
                    this.audio.currentTime = clampSeekTarget(resumePosition, this.audio.duration);
                } catch (e) { /* pendingSeek applies on loadedmetadata */ }
            }
        }

        /* Synchronous play() inside the user gesture / lock-screen handler. */
        this._callPlay(generation);

        this._syncAfterPlay();
        this._emit('state', { userInitiated: !!userInitiated });
        this.persistNow();
        return true;
    };

    PlaybackEngine.prototype.pause = function () {
        if (!this.currentEntry) return false;
        if (this._pausedAt == null || this._isActivelyPlaying()) {
            this._pausedAt = this._now();
        }
        this._resumeCheck = null;
        this.generation++;
        this.intent = 'paused';
        if (this.status !== 'ended') this.status = 'paused';
        try { this.audio.pause(); } catch (e) { /* ignore */ }
        this._syncPlaybackState();
        this._syncPositionState(true);
        this._syncWatchdog();
        this._emit('pause', {});
        this._emit('state', {});
        this.persistNow();
        return true;
    };

    PlaybackEngine.prototype.stop = function (opts) {
        opts = opts || {};
        this._pausedAt = this._now();
        this._resumeCheck = null;
        this.generation++;
        this.intent = 'idle';
        this.status = 'idle';
        try { this.audio.pause(); } catch (e) { /* ignore */ }
        if (opts.clearQueue) {
            this.queue = [];
            this.order = [];
            this.orderPos = -1;
            this.currentIndex = -1;
            this.sourcePlaylistId = null;
            this._pendingSeek = null;
            this._sourceState = new Map();
            this._resetSkipStreak();
            this._clearPrefetch();
            try {
                if (typeof this.audio.removeAttribute === 'function') {
                    this.audio.removeAttribute('src');
                } else {
                    this.audio.src = '';
                }
                if (typeof this.audio.load === 'function') this.audio.load();
            } catch (e) { /* ignore */ }
            if (this._mediaSession) {
                try { this._mediaSession.metadata = null; } catch (e) { /* ignore */ }
            }
            this._emit('track', { reason: 'stop-clear', autoplay: false, userInitiated: false });
        } else if (this.currentEntry) {
            var startAt = Math.max(0, Number(this._getStartOffset(this.currentEntry)) || 0);
            this._pendingSeek = startAt > 0 ? startAt : null;
            try { this.audio.currentTime = clampSeekTarget(startAt, this.audio.duration); } catch (e) { /* ignore */ }
        }
        this._syncPlaybackState();
        this._syncWatchdog();
        this._emit('state', {});
        this.persistNow();
        return true;
    };

    PlaybackEngine.prototype.toggle = function (userInitiated) {
        if (!this.currentEntry) return false;
        if (this._isActivelyPlaying()) {
            return this.pause();
        }
        return this.play(userInitiated);
    };

    PlaybackEngine.prototype.next = function (opts) {
        opts = opts || {};
        if (!this.currentEntry) return false;
        var auto = !!opts.auto;
        if (auto && this.repeatMode === 'one') {
            return this._restartCurrent('repeat-one');
        }
        // Known-unfetchable entries are skipped synchronously; they never
        // become the current track, so no UI/speech work runs for them.
        var found = this._findNextPlayable(auto, true);
        if (found.pos < 0) {
            this._noteSkips(found.skipped);
            this._finishQueue();
            return false;
        }
        var activated = this._activate(found.pos, {
            autoplay: true,
            userInitiated: !!opts.userInitiated,
            reason: auto ? 'auto-next' : 'manual-next'
        });
        if (activated) this._noteSkips(found.skipped);
        return activated;
    };

    PlaybackEngine.prototype.prev = function (opts) {
        opts = opts || {};
        if (!this.currentEntry) return false;
        var position = isFiniteNumber(this.audio.currentTime) ? this.audio.currentTime : 0;
        if (position > 3) {
            var startAt = Math.max(0, Number(this._getStartOffset(this.currentEntry)) || 0);
            this.seekTo(startAt);
            return true;
        }
        if (this.orderPos > 0) {
            // Explicit user navigation retries the entry from the primary
            // source even if preloading previously marked it unavailable.
            this._sourceState.delete(this.order[this.orderPos - 1]);
            return this._activate(this.orderPos - 1, {
                autoplay: true,
                userInitiated: !!opts.userInitiated,
                reason: 'manual-prev'
            });
        }
        if (this.repeatMode === 'all' && this.order.length > 1) {
            this._sourceState.delete(this.order[this.order.length - 1]);
            return this._activate(this.order.length - 1, {
                autoplay: true,
                userInitiated: !!opts.userInitiated,
                reason: 'manual-prev-wrap'
            });
        }
        var restartAt = Math.max(0, Number(this._getStartOffset(this.currentEntry)) || 0);
        this.seekTo(restartAt);
        return true;
    };

    PlaybackEngine.prototype._restartCurrent = function (reason) {
        var entry = this.currentEntry;
        if (!entry) return false;
        this.generation++;
        this.activationId++;
        var generation = this.generation;
        this._retryCount = 0;
        this._stallRecoveries = 0;
        this._beginAttempts(this.currentIndex, entry, this._currentSource);
        var startAt = Math.max(0, Number(this._getStartOffset(entry)) || 0);
        this._pendingSeek = startAt > 0 ? startAt : null;
        this._lastProgressAt = this._now();
        this._lastProgressPosition = startAt;
        this.intent = 'playing';
        this.status = 'loading';
        if (!this.audio.src) {
            this.audio.src = this._entrySourceUrl(entry, this._currentSource);
        }
        try { this.audio.currentTime = clampSeekTarget(startAt, this.audio.duration); } catch (e) { /* ignore */ }
        this._callPlay(generation);
        this._syncAfterPlay();
        this._emit('track', { reason: reason || 'restart', autoplay: true, userInitiated: false });
        this._emit('state', {});
        this.persistNow();
        return true;
    };

    PlaybackEngine.prototype._finishQueue = function () {
        this._pausedAt = this._now();
        this._resumeCheck = null;
        this.generation++;
        this.intent = 'paused';
        this.status = 'ended';
        try { this.audio.pause(); } catch (e) { /* ignore */ }
        if (this.currentEntry) {
            var startAt = Math.max(0, Number(this._getStartOffset(this.currentEntry)) || 0);
            this._pendingSeek = startAt > 0 ? startAt : null;
            try { this.audio.currentTime = clampSeekTarget(startAt, this.audio.duration); } catch (e) { /* ignore */ }
        }
        this._clearPrefetch();
        this._syncPlaybackState();
        this._syncPositionState(true);
        this._syncWatchdog();
        this._emit('ended-queue', {});
        this._emit('state', {});
        this.persistNow();
    };

    /* ------------------------------------------------------------ seek */

    PlaybackEngine.prototype.seekTo = function (seconds) {
        if (!this.currentEntry || !isFiniteNumber(seconds)) return false;
        var duration = this.audio.duration;
        var target = clampSeekTarget(seconds, duration);
        if (this.audio.readyState < 1) {
            this._pendingSeek = target;
            try { this.audio.currentTime = target; } catch (e) { /* applied on metadata */ }
        } else {
            this._pendingSeek = null;
            try { this.audio.currentTime = target; } catch (e) { return false; }
        }
        this._lastProgressAt = this._now();
        this._lastProgressPosition = target;
        if (this._resumeCheck) {
            this._resumeCheck.baselinePosition = target;
            this._resumeCheck.deadline = this._now() + RESUME_CHECK_MS;
        }
        if (this.status === 'ended' && (!isFiniteNumber(duration) || target < duration)) {
            this.status = 'paused';
            this.intent = 'paused';
        }
        this._syncPlaybackState();
        this._syncPositionState(true);
        this._emit('position', { seek: true, position: target });
        this._emit('state', {});
        return true;
    };

    PlaybackEngine.prototype.seekBy = function (delta) {
        if (!isFiniteNumber(delta)) return false;
        var base = this._pendingSeek;
        if (!isFiniteNumber(base)) {
            base = isFiniteNumber(this.audio.currentTime) ? this.audio.currentTime : 0;
        }
        return this.seekTo(base + delta);
    };

    /* ------------------------------------------------------------ modes */

    PlaybackEngine.prototype.setShuffle = function (shuffle) {
        var value = !!shuffle;
        if (value === this.shuffle) return;
        this.shuffle = value;
        if (this.queue.length > 0 && this.currentIndex >= 0) {
            this.order = buildOrder(this.queue.length, this.currentIndex, value, this._rng);
            this.orderPos = this.order.indexOf(this.currentIndex);
        }
        this._updatePrefetch();
        this._emit('state', {});
    };

    PlaybackEngine.prototype.setRepeatMode = function (mode) {
        if (['none', 'all', 'one'].indexOf(mode) < 0) return;
        if (mode === this.repeatMode) return;
        this.repeatMode = mode;
        this._updatePrefetch();
        this._emit('state', {});
    };

    /* --------------------------------------------------------- prefetch */
    /*
     * Up to `preloadAhead` upcoming playable tracks are preloaded with
     * muted elements that are never played. A preload error records that
     * source as failed and immediately re-targets the slot at the fallback
     * source; when both sources fail the entry is known-unavailable and
     * transitions skip it. Each assignment owns a fresh element so events
     * from a discarded load can never be attributed to a new target.
     */

    PlaybackEngine.prototype._createPreloadElement = function () {
        var el = null;
        if (this._createPreloader) {
            try { el = this._createPreloader(); } catch (e) { el = null; }
        } else if (typeof global.Audio === 'function') {
            try { el = new global.Audio(); } catch (e) { el = null; }
        }
        if (!el) return null;
        try { el.muted = true; } catch (e) { /* ignore */ }
        try { el.preload = 'auto'; } catch (e) { /* ignore */ }
        try { el.playsInline = true; } catch (e) { /* ignore */ }
        return el;
    };

    PlaybackEngine.prototype._releasePreloadAssignment = function (assignment) {
        assignment.active = false;
        var el = assignment.el;
        if (el && typeof el.removeEventListener === 'function') {
            el.removeEventListener('error', assignment.onError);
            el.removeEventListener('canplay', assignment.onReady);
            el.removeEventListener('loadedmetadata', assignment.onReady);
        }
        if (!el) return;
        try { el.pause(); } catch (e) { /* ignore */ }
        try {
            if (typeof el.removeAttribute === 'function') {
                el.removeAttribute('src');
            } else {
                el.src = '';
            }
            if (typeof el.load === 'function') el.load();
        } catch (e) { /* ignore */ }
    };

    PlaybackEngine.prototype._clearPrefetch = function () {
        var assignments = this._preloadAssignments;
        this._preloadAssignments = [];
        for (var i = 0; i < assignments.length; i++) {
            this._releasePreloadAssignment(assignments[i]);
        }
    };

    PlaybackEngine.prototype._startPreloadAssignment = function (item, source, url) {
        var el = this._createPreloadElement();
        if (!el) return null;
        var self = this;
        var assignment = {
            el: el,
            index: item.index,
            source: source,
            url: url,
            active: true,
            onError: null,
            onReady: null
        };
        assignment.onError = function () {
            if (!assignment.active) return;
            assignment.active = false;
            self._preloadAssignments = self._preloadAssignments.filter(function (a) {
                return a !== assignment;
            });
            self._releasePreloadAssignment(assignment);
            self._markSource(assignment.index, assignment.source, 'failed');
            // Recompute the window: the same entry now targets its
            // fallback source, or drops out as known-unavailable and the
            // next playable track enters the window.
            self._updatePrefetch();
        };
        assignment.onReady = function () {
            if (!assignment.active) return;
            self._markSource(assignment.index, assignment.source, 'ready');
        };
        if (typeof el.addEventListener === 'function') {
            el.addEventListener('error', assignment.onError);
            el.addEventListener('canplay', assignment.onReady);
            el.addEventListener('loadedmetadata', assignment.onReady);
        }
        try {
            el.src = url;
            if (typeof el.load === 'function') el.load();
        } catch (e) { /* prefetch is best-effort only */ }
        return assignment;
    };

    PlaybackEngine.prototype._updatePrefetch = function () {
        if (this._updatingPrefetch) {
            this._prefetchUpdatePending = true;
            return;
        }
        this._updatingPrefetch = true;
        try {
            do {
                this._prefetchUpdatePending = false;
                this._updatePrefetchOnce();
            } while (this._prefetchUpdatePending);
        } finally {
            this._updatingPrefetch = false;
        }
    };

    PlaybackEngine.prototype._updatePrefetchOnce = function () {
        var desired = [];
        if (this._preloadAhead > 0 && this.currentEntry) {
            var currentUrl = this._entrySourceUrl(this.currentEntry, this._currentSource);
            var seenUrls = new Set();
            var upcoming = this._upcomingPositions(this.order.length);
            for (var i = 0; i < upcoming.length && desired.length < this._preloadAhead; i++) {
                var item = upcoming[i];
                var source = this._chooseSource(item.index, item.entry);
                var url = this._entrySourceUrl(item.entry, source);
                if (!url || url === currentUrl || seenUrls.has(url)) continue;
                seenUrls.add(url);
                desired.push({ index: item.index, entry: item.entry, source: source, url: url });
            }
        }

        var kept = [];
        var assignments = this._preloadAssignments;
        this._preloadAssignments = [];
        for (var a = 0; a < assignments.length; a++) {
            var assignment = assignments[a];
            var stillDesired = desired.some(function (d) {
                return d.index === assignment.index && d.url === assignment.url;
            });
            if (stillDesired && assignment.active) {
                kept.push(assignment);
            } else {
                this._releasePreloadAssignment(assignment);
            }
        }
        this._preloadAssignments = kept;

        for (var d = 0; d < desired.length; d++) {
            var want = desired[d];
            var exists = kept.some(function (k) {
                return k.index === want.index && k.url === want.url;
            });
            if (exists) continue;
            var started = this._startPreloadAssignment(want, want.source, want.url);
            if (started) this._preloadAssignments.push(started);
        }
    };

    /* ----------------------------------------------------- media session */

    PlaybackEngine.prototype._registerMediaSessionHandlers = function () {
        var session = this._mediaSession;
        if (!session || typeof session.setActionHandler !== 'function') return;
        var self = this;
        var handlers = {
            play: function () { self.play(true); },
            pause: function () { self.pause(); },
            stop: function () { self.stop({ clearQueue: false }); },
            previoustrack: function () { self.prev({ userInitiated: true }); },
            nexttrack: function () { self.next({ auto: false, userInitiated: true }); },
            seekbackward: function (details) {
                var offset = details && isFiniteNumber(details.seekOffset) ? details.seekOffset : 10;
                self.seekBy(-offset);
            },
            seekforward: function (details) {
                var offset = details && isFiniteNumber(details.seekOffset) ? details.seekOffset : 10;
                self.seekBy(offset);
            },
            seekto: function (details) {
                if (details && isFiniteNumber(details.seekTime)) {
                    self.seekTo(details.seekTime);
                }
            }
        };
        Object.keys(handlers).forEach(function (action) {
            try {
                session.setActionHandler(action, handlers[action]);
            } catch (e) {
                /* Unsupported action on this platform: keep the rest. */
            }
        });
    };

    PlaybackEngine.prototype._updateMetadata = function () {
        var session = this._mediaSession;
        var entry = this.currentEntry;
        if (!session || !entry || !this._MediaMetadata) return;
        try {
            var artwork = [];
            if (entry.artworkUrl) {
                artwork.push({
                    src: entry.artworkUrl,
                    sizes: '512x512',
                    type: entry.artworkType || 'image/webp'
                });
            }
            session.metadata = new this._MediaMetadata({
                title: entry.title || '',
                artist: entry.artist || '',
                album: entry.album || '',
                artwork: artwork
            });
        } catch (e) { /* metadata must never block playback */ }
    };

    // Re-publish Media Session metadata (e.g. after the UI learned that
    // the primary artwork URL is broken and switched to the fallback).
    PlaybackEngine.prototype.refreshMetadata = function () {
        this._updateMetadata();
    };

    PlaybackEngine.prototype._syncPlaybackState = function () {
        var session = this._mediaSession;
        if (!session) return;
        try {
            if (!this.currentEntry) {
                session.playbackState = 'none';
            } else if (this._isActivelyPlaying()) {
                session.playbackState = 'playing';
            } else {
                session.playbackState = 'paused';
            }
        } catch (e) { /* ignore */ }
    };

    PlaybackEngine.prototype._syncPositionState = function (force) {
        var session = this._mediaSession;
        if (!session || typeof session.setPositionState !== 'function') return;
        var now = this._now();
        if (!force && now - this._lastPositionStateAt < POSITION_STATE_INTERVAL_MS) return;
        var duration = this.audio.duration;
        var position = this.audio.currentTime;
        if (!isFiniteNumber(duration) || duration <= 0 || !isFiniteNumber(position)) return;
        this._lastPositionStateAt = now;
        try {
            session.setPositionState({
                duration: duration,
                playbackRate: isFiniteNumber(this.audio.playbackRate) && this.audio.playbackRate > 0
                    ? this.audio.playbackRate
                    : 1,
                position: Math.max(0, Math.min(position, duration))
            });
        } catch (e) { /* ignore */ }
    };

    /* --------------------------------------------------------- watchdog */

    PlaybackEngine.prototype._syncWatchdog = function () {
        var shouldRun = this._isActivelyPlaying();
        if (shouldRun && this._watchdogTimer === null && this._setInterval) {
            var self = this;
            this._watchdogTimer = this._setInterval(function () {
                self.checkStall(self._now());
            }, 5000);
        } else if (!shouldRun && this._watchdogTimer !== null && this._clearInterval) {
            this._clearInterval(this._watchdogTimer);
            this._watchdogTimer = null;
        }
    };

    PlaybackEngine.prototype.checkStall = function (nowMs) {
        var now = isFiniteNumber(nowMs) ? nowMs : this._now();
        if (this.intent !== 'playing') return false;
        if (this.status !== 'loading' && this.status !== 'playing' && this.status !== 'buffering') {
            return false;
        }
        if (!this.currentEntry || this.audio.ended) return false;
        // Early resume recovery: shortly after a resume, no `playing`
        // event and no position progress means the element is likely in
        // the silent/frozen state. Reload once, preserving position,
        // instead of waiting for the full stall timeout. Very low
        // readyState is treated as ordinary slow buffering and left to
        // the normal stall handling below.
        if (this._resumeCheck && now >= this._resumeCheck.deadline) {
            var positionNow = isFiniteNumber(this.audio.currentTime)
                ? this.audio.currentTime
                : this._resumeCheck.baselinePosition;
            if (positionNow > this._resumeCheck.baselinePosition + 0.25) {
                this._resumeCheck = null;
            } else if (this.audio.readyState >= 2 &&
                this._resumeCheck.recoveries < MAX_RESUME_RECOVERIES) {
                this._resumeCheck.recoveries++;
                this._resumeCheck.deadline = now + RESUME_CHECK_MS;
                this._resumeCheck.baselinePosition = positionNow;
                this.generation++;
                var resumeGeneration = this.generation;
                this._pendingSeek = positionNow > 0 ? positionNow : this._pendingSeek;
                this._lastProgressAt = now;
                this._lastProgressPosition = positionNow;
                this.status = 'loading';
                try {
                    if (typeof this.audio.load === 'function') this.audio.load();
                } catch (e) { /* ignore */ }
                if (positionNow > 0) {
                    try {
                        this.audio.currentTime = clampSeekTarget(positionNow, this.audio.duration);
                    } catch (e) { /* pendingSeek applies on loadedmetadata */ }
                }
                this._callPlay(resumeGeneration);
                this._syncPlaybackState();
                this._emit('state', { resumeRecovery: this._resumeCheck.recoveries });
                return true;
            } else if (this._resumeCheck.recoveries >= MAX_RESUME_RECOVERIES) {
                // Give up the early check; the stall watchdog still applies.
                this._resumeCheck = null;
            }
        }
        // A frozen position is a stall even when readyState looks healthy:
        // that is exactly the "shows playing but silent" failure mode.
        if (now - this._lastProgressAt < STALL_TIMEOUT_MS) return false;

        if (this._stallRecoveries < MAX_STALL_RECOVERIES) {
            this._stallRecoveries++;
            this.generation++;
            var generation = this.generation;
            var position = isFiniteNumber(this.audio.currentTime) ? this.audio.currentTime : 0;
            this._pendingSeek = position > 0 ? position : null;
            this._lastProgressAt = now;
            this._lastProgressPosition = position;
            this.status = 'loading';
            try {
                if (typeof this.audio.load === 'function') this.audio.load();
            } catch (e) { /* ignore */ }
            if (position > 0) {
                try {
                    this.audio.currentTime = clampSeekTarget(position, this.audio.duration);
                } catch (e) { /* pendingSeek applies on loadedmetadata */ }
            }
            this._callPlay(generation);
            this._syncPlaybackState();
            this._emit('state', { stallRecovery: this._stallRecoveries });
            return true;
        }

        this._handleFailure({ name: 'StallError' }, this.generation);
        return true;
    };

    /* ---------------------------------------------------------- failures */

    PlaybackEngine.prototype._handleFailure = function (error, generation) {
        if (generation !== this.generation) return;
        if (!this.currentEntry || this.intent !== 'playing') return;
        var name = error && error.name ? String(error.name) : '';

        if (name === 'AbortError') {
            /* Superseded by pause/src change: normal, never revive playback. */
            return;
        }

        if (name === 'NotAllowedError') {
            this.status = 'blocked';
            this._syncPlaybackState();
            this._syncWatchdog();
            this._notice('blocked', { entry: this.currentEntry });
            this._emit('state', {});
            this.persistNow();
            return;
        }

        var entry = this.currentEntry;
        this._markSource(this.currentIndex, this._currentSource, 'failed');

        if (this._attemptIndex + 1 < this._attemptSources.length) {
            // Next attempt: the fallback source when one is usable,
            // otherwise the historical same-URL reload. Position and
            // play() stay synchronous within this handler.
            this._attemptIndex++;
            this._retryCount++;
            this._currentSource = this._attemptSources[this._attemptIndex];
            this.generation++;
            var retryGeneration = this.generation;
            var position = isFiniteNumber(this.audio.currentTime) ? this.audio.currentTime : 0;
            this._pendingSeek = position > 0 ? position : this._pendingSeek;
            this._lastProgressAt = this._now();
            this._lastProgressPosition = position;
            this.status = 'loading';
            this._suppressErrorUntil = this._now() + 250;
            var url = this._entrySourceUrl(entry, this._currentSource);
            try {
                if (url && this.audio.src !== url) {
                    this.audio.src = url;
                } else if (typeof this.audio.load === 'function') {
                    /* Same URL, no cache-buster: range/cache behaviour is preserved. */
                    this.audio.load();
                }
            } catch (e) { /* ignore */ }
            if (position > 0) {
                try {
                    this.audio.currentTime = clampSeekTarget(position, this.audio.duration);
                } catch (e) { /* pendingSeek applies on loadedmetadata */ }
            }
            this._callPlay(retryGeneration);
            this._syncPlaybackState();
            this._syncWatchdog();
            this._emit('state', { retry: this._retryCount, source: this._currentSource });
            return;
        }

        this._consecutiveFailures++;
        var failureCap = Math.min(this.queue.length, MAX_CONSECUTIVE_FAILURES);
        // Failure advance moves to another track even in repeat-one.
        var found = this._findNextPlayable(false, false);

        if (this._consecutiveFailures >= failureCap || found.pos < 0) {
            this._consecutiveSkips += 1 + found.skipped;
            this.intent = 'paused';
            this.status = 'error';
            try { this.audio.pause(); } catch (e) { /* ignore */ }
            this._suppressErrorUntil = this._now() + 250;
            this._syncPlaybackState();
            this._syncWatchdog();
            this._notice('all-failed', { entry: entry });
            this._emit('state', {});
            this.persistNow();
            return;
        }

        this._notice('track-failed-skip', {
            entry: entry,
            consecutiveSkips: this._consecutiveSkips + 1 + found.skipped
        });
        this._suppressErrorUntil = this._now() + 250;
        this._activate(found.pos, {
            autoplay: true,
            userInitiated: false,
            reason: 'error-skip'
        });
        /* _activate resets the suppression flag; restore it so a trailing
         * error event from the failed track is not blamed on the new one.
         * The new track's own play() rejection still reports real failures. */
        this._suppressErrorUntil = this._now() + 250;
        this._noteSkips(1 + found.skipped);
    };

    /* ------------------------------------------------------ audio events */

    PlaybackEngine.prototype._handlePlayEvent = function () {
        if (!this.currentEntry) return;
        if (this.intent === 'playing' && this.status === 'loading' && this.audio.readyState >= 3) {
            this.status = 'playing';
        }
        this._syncPlaybackState();
        this._syncPositionState(true);
        this._emit('state', {});
    };

    PlaybackEngine.prototype._handlePlayingEvent = function () {
        if (!this.currentEntry) return;
        // A late `playing` event queued before a user pause must not revive
        // intent while the element is actually paused.
        if (this.audio.paused && this.intent !== 'playing') return;
        this._pendingPlayGeneration = -1;
        this.intent = 'playing';
        this.status = 'playing';
        this._consecutiveFailures = 0;
        this._retryCount = 0;
        this._stallRecoveries = 0;
        this._resetSkipStreak();
        this._markSource(this.currentIndex, this._currentSource, 'ready');
        // A track that actually played earns a fresh attempt sequence for
        // a later mid-track failure (fallback if usable, else one retry).
        this._beginAttempts(this.currentIndex, this.currentEntry, this._currentSource);
        if (this._attemptSources.length === 1) this._attemptSources.push(this._currentSource);
        this._pausedAt = null;
        this._resumeCheck = null;
        this._lastProgressAt = this._now();
        this._lastProgressPosition = isFiniteNumber(this.audio.currentTime)
            ? this.audio.currentTime
            : 0;
        this._syncPlaybackState();
        this._syncPositionState(true);
        this._syncWatchdog();
        this._emit('playing', {});
        this._emit('state', {});
    };

    PlaybackEngine.prototype._handlePauseEvent = function () {
        if (!this.currentEntry) return;
        if (this.intent !== 'playing') return;
        if (this.status !== 'playing' && this.status !== 'buffering') return;
        if (this._pendingPlayGeneration === this.generation) return;
        if (this.audio.ended) return;
        /* External interruption (call, another app, OS): reflect reality. */
        this._pausedAt = this._now();
        this._resumeCheck = null;
        this.generation++;
        this.intent = 'paused';
        this.status = 'paused';
        this._syncPlaybackState();
        this._syncPositionState(true);
        this._syncWatchdog();
        this._emit('pause', { external: true });
        this._emit('state', {});
        this.persistNow();
    };

    PlaybackEngine.prototype._handleEndedEvent = function () {
        if (!this.currentEntry || this.intent !== 'playing') return;
        if (!this.audio.ended) return;
        /*
         * Synchronous transition: next() assigns src and calls play()
         * before any hook (UI/speech/persistence) runs.
         */
        this.next({ auto: true, userInitiated: false });
    };

    PlaybackEngine.prototype._handleErrorEvent = function () {
        if (this._now() <= this._suppressErrorUntil) {
            /* Trailing duplicate of the failure that just triggered a
             * retry/skip. A genuine failure of the new attempt still
             * surfaces through its play() rejection (or a later error). */
            this._suppressErrorUntil = 0;
            return;
        }
        if (!this.currentEntry) return;
        if (this.intent !== 'playing') {
            if (this.status === 'paused' || this.status === 'loading') {
                this._markSource(this.currentIndex, this._currentSource, 'failed');
                this.status = 'error';
                this._syncPlaybackState();
                this._emit('state', {});
            }
            return;
        }
        var code = this.audio.error && this.audio.error.code;
        this._handleFailure({ name: 'MediaError', code: code }, this.generation);
    };

    PlaybackEngine.prototype._handleWaitingEvent = function () {
        if (!this.currentEntry || this.intent !== 'playing') return;
        if (this.status === 'playing' || this.status === 'loading') {
            this.status = 'buffering';
            this._syncPlaybackState();
            this._syncWatchdog();
            this._emit('state', {});
        }
    };

    PlaybackEngine.prototype._handleCanPlayEvent = function () {
        if (!this.currentEntry || this.intent !== 'playing') return;
        if ((this.status === 'loading' || this.status === 'buffering') && !this.audio.paused) {
            this.status = 'playing';
            this._syncPlaybackState();
            this._emit('state', {});
        }
    };

    PlaybackEngine.prototype._handleLoadedMetadataEvent = function () {
        if (!this.currentEntry) return;
        if (this._pendingSeek !== null) {
            var target = this._pendingSeek;
            var duration = this.audio.duration;
            target = clampSeekTarget(target, duration);
            var current = isFiniteNumber(this.audio.currentTime) ? this.audio.currentTime : 0;
            if (Math.abs(current - target) > 0.5) {
                try { this.audio.currentTime = target; } catch (e) { /* ignore */ }
            }
            this._pendingSeek = null;
            this._lastProgressPosition = target;
        }
        this._syncPositionState(true);
        this._emit('metadata', {
            duration: isFiniteNumber(this.audio.duration) ? this.audio.duration : null
        });
        this._emit('position', {});
    };

    PlaybackEngine.prototype._handleSeekedEvent = function () {
        if (!this.currentEntry) return;
        this._lastProgressAt = this._now();
        this._lastProgressPosition = isFiniteNumber(this.audio.currentTime)
            ? this.audio.currentTime
            : 0;
        this._syncPositionState(true);
        this._emit('position', { seek: true });
    };

    PlaybackEngine.prototype._handleRateChangeEvent = function () {
        this._syncPositionState(true);
    };

    PlaybackEngine.prototype._handleTimeUpdateEvent = function () {
        if (!this.currentEntry) return;
        var position = this.audio.currentTime;
        if (isFiniteNumber(position) && position > this._lastProgressPosition + 0.1) {
            this._lastProgressPosition = position;
            this._lastProgressAt = this._now();
        }
        this._syncPositionState(false);
        var now = this._now();
        if (this.intent === 'playing' && now - this._lastPersistAt >= PERSIST_INTERVAL_MS) {
            this.persistNow();
        }
        this._emit('position', {});
    };

    PlaybackEngine.prototype.destroy = function () {
        if (this._watchdogTimer !== null && this._clearInterval) {
            this._clearInterval(this._watchdogTimer);
            this._watchdogTimer = null;
        }
        if (typeof this.audio.removeEventListener === 'function') {
            for (var name in this._boundHandlers) {
                if (Object.prototype.hasOwnProperty.call(this._boundHandlers, name)) {
                    this.audio.removeEventListener(name, this._boundHandlers[name]);
                }
            }
        }
        this._clearPrefetch();
        if (this._mediaSession && typeof this._mediaSession.setActionHandler === 'function') {
            var actions = ['play', 'pause', 'stop', 'previoustrack', 'nexttrack',
                'seekbackward', 'seekforward', 'seekto'];
            for (var i = 0; i < actions.length; i++) {
                try { this._mediaSession.setActionHandler(actions[i], null); } catch (e) { /* ignore */ }
            }
        }
    };

    var api = {
        PlaybackEngine: PlaybackEngine,
        buildOrder: buildOrder,
        nextOrderPosition: nextOrderPosition
    };

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    }
    global.PlaybackEngine = PlaybackEngine;
    global.PlaybackEngineUtils = api;
})(typeof window !== 'undefined' ? window : globalThis);
