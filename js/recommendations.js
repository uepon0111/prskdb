/*
 * Recommendation logic for the home screen (pure, testable in Node).
 *
 * Listening statistics live only in the browser (localStorage). A track
 * counts as "listened" once the listener has actually heard at least
 * 30 seconds of it (or half of it, for shorter tracks). Recommendations
 * favour tracks matching the units / singing characters / creators
 * (lyricist, composer, arranger) the listener plays often, weighted
 * toward tracks with fewer plays. The weighting is
 * a gradient, not a cutoff: frequently played tracks can still appear
 * when their affinity is strong or candidates are scarce.
 */
(function (global) {
    'use strict';

    var STORAGE_KEY = 'sekaiMusicListenStats_v1';
    var STATS_VERSION = 1;
    var RECENT_LIMIT = 12;
    var RECENT_EXCLUDE_COUNT = 5;
    var MAX_SONG_ENTRIES = 2000;
    // Creator names are far more numerous than songs/units/characters;
    // sharing the song cap would silently drop newly heard creators
    // once 2000 distinct names had accumulated.
    var MAX_CREATOR_ENTRIES = 6000;
    var LISTEN_THRESHOLD_SECONDS = 30;
    // Position samples arrive via timeupdate; a larger jump is a seek or a
    // stall recovery, not listened time.
    var MAX_SAMPLE_DELTA_SECONDS = 5;

    function isFiniteNumber(value) {
        return typeof value === 'number' && Number.isFinite(value);
    }

    function sanitizeCount(value) {
        if (!isFiniteNumber(value) || value <= 0) return 0;
        return Math.min(Math.floor(value), 1000000);
    }

    function sanitizeKey(value) {
        if (value == null) return '';
        var key = String(value).slice(0, 80);
        return key;
    }

    function emptyStats() {
        return {
            v: STATS_VERSION,
            total: 0,
            songs: {},
            units: {},
            chars: {},
            creators: {},
            recent: []
        };
    }

    // Creator names like "constructor" / "__proto__" must be ordinary
    // keys: plain assignment/read would hit Object.prototype members.
    function setCount(map, key, count) {
        if (key === '__proto__') {
            Object.defineProperty(map, key, {
                value: count, enumerable: true, writable: true, configurable: true
            });
        } else {
            map[key] = count;
        }
    }

    function bumpCount(map, key) {
        var current = Object.prototype.hasOwnProperty.call(map, key) ? map[key] : 0;
        setCount(map, key, (typeof current === 'number' ? current : 0) + 1);
    }

    function normalizeCountMap(raw, limit) {
        var out = {};
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
        Object.keys(raw).slice(0, limit || MAX_SONG_ENTRIES).forEach(function (key) {
            var cleanKey = sanitizeKey(key);
            var count = sanitizeCount(raw[key]);
            if (cleanKey && count > 0) setCount(out, cleanKey, count);
        });
        return out;
    }

    // Tolerates corrupt / foreign / older data: anything unusable becomes
    // an empty (but valid) stats object instead of throwing.
    function normalizeStats(raw) {
        var stats = emptyStats();
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return stats;
        stats.total = sanitizeCount(raw.total);
        stats.units = normalizeCountMap(raw.units);
        stats.chars = normalizeCountMap(raw.chars);
        // Older stored stats have no creator aggregation yet; they
        // simply start accumulating it from the next counted listen.
        stats.creators = normalizeCountMap(raw.creators, MAX_CREATOR_ENTRIES);
        if (raw.songs && typeof raw.songs === 'object' && !Array.isArray(raw.songs)) {
            Object.keys(raw.songs).slice(0, MAX_SONG_ENTRIES).forEach(function (key) {
                var cleanKey = sanitizeKey(key);
                var entry = raw.songs[key];
                if (!cleanKey || !entry || typeof entry !== 'object') return;
                var count = sanitizeCount(entry.c);
                if (count <= 0) return;
                stats.songs[cleanKey] = {
                    c: count,
                    last: isFiniteNumber(entry.last) && entry.last > 0 ? entry.last : 0
                };
            });
        }
        if (Array.isArray(raw.recent)) {
            var seen = Object.create(null);
            raw.recent.forEach(function (id) {
                var cleanId = sanitizeKey(id);
                if (!cleanId || seen[cleanId]) return;
                seen[cleanId] = true;
                if (stats.recent.length < RECENT_LIMIT) stats.recent.push(cleanId);
            });
        }
        if (stats.total <= 0) {
            // Derive a total from song counts so partially written data
            // still behaves as "has history".
            stats.total = Object.keys(stats.songs).reduce(function (sum, key) {
                return sum + stats.songs[key].c;
            }, 0);
        }
        return stats;
    }

    function parseStats(json) {
        if (typeof json !== 'string' || !json) return emptyStats();
        try {
            return normalizeStats(JSON.parse(json));
        } catch (e) {
            return emptyStats();
        }
    }

    function serializeStats(stats) {
        return JSON.stringify(normalizeStats(stats));
    }

    function listenThresholdSeconds(duration) {
        if (isFiniteNumber(duration) && duration > 0) {
            return Math.min(LISTEN_THRESHOLD_SECONDS, duration / 2);
        }
        return LISTEN_THRESHOLD_SECONDS;
    }


    /*
     * Creator names in the master data: joint credits are joined with
     * 、 , / × & ＆ (e.g. "Giga、TeddyLoid", "八王子P / Giga"), while
     * ・ is part of single names (ユリイ・カノン, シアン・キノ) and
     * parentheses carry aliases (堀江晶太(kemu)), so neither is split.
     * "-" is a placeholder for "no credit". The same person credited
     * for several roles of one track counts once.
     */
    function creatorKeysOf(source) {
        var names = [];
        if (Array.isArray(source)) {
            names = source;
        } else if (source && typeof source === 'object') {
            names = [source.lyricist, source.composer, source.arranger];
        } else if (source != null) {
            names = [source];
        }
        var seen = Object.create(null);
        var keys = [];
        names.forEach(function (name) {
            if (name == null) return;
            String(name).split(/[、,／/×&＆]/).forEach(function (part) {
                var key = part.replace(/[\s\u00a0\u3000]+/g, ' ').trim().toLowerCase();
                if (!key || key === '-' || seen[key]) return;
                seen[key] = true;
                keys.push(sanitizeKey(key));
            });
        });
        return keys.filter(Boolean);
    }

    /*
     * Tracks actually-heard time for one track activation. The caller
     * feeds position samples; seeks and pauses do not accumulate.
     * observe() returns the listen event exactly once, when the threshold
     * is crossed.
     */
    function createListenTracker() {
        var current = null;

        function start(entry) {
            if (!entry || entry.musicId == null) {
                current = null;
                return;
            }
            current = {
                musicId: String(entry.musicId),
                unit: sanitizeKey(entry.unit),
                characters: Array.isArray(entry.characters)
                    ? entry.characters.map(sanitizeKey).filter(Boolean)
                    : [],
                creators: creatorKeysOf(entry.creators),
                accumulated: 0,
                lastPosition: null,
                lastNowMs: null,
                counted: false
            };
        }

        function observe(sample) {
            if (!current || current.counted || !sample) return null;
            var position = sample.position;
            if (!isFiniteNumber(position) || position < 0) return null;
            var nowMs = isFiniteNumber(sample.nowMs) ? sample.nowMs : null;
            if (sample.seek || !sample.playing) {
                current.lastPosition = position;
                current.lastNowMs = nowMs;
                return null;
            }
            if (current.lastPosition != null) {
                var delta = position - current.lastPosition;
                // Cap by wall-clock elapsed so background-throttled
                // samples still count real listening, while seek jumps
                // (position delta far beyond elapsed time) do not.
                var cap = MAX_SAMPLE_DELTA_SECONDS;
                if (nowMs != null && current.lastNowMs != null && nowMs >= current.lastNowMs) {
                    cap = (nowMs - current.lastNowMs) / 1000 + 1;
                }
                if (delta > 0) current.accumulated += Math.min(delta, cap);
            }
            current.lastPosition = position;
            current.lastNowMs = nowMs;
            if (current.accumulated >= listenThresholdSeconds(sample.duration)) {
                current.counted = true;
                return {
                    musicId: current.musicId,
                    unit: current.unit,
                    characters: current.characters.slice(),
                    creators: current.creators.slice()
                };
            }
            return null;
        }

        function reset() {
            current = null;
        }

        // Queue ended and the same track is played again: allow counting
        // the new listen without a fresh track event.
        function rearm() {
            if (!current) return;
            current.accumulated = 0;
            current.lastPosition = null;
            current.lastNowMs = null;
            current.counted = false;
        }

        function markCounted() {
            if (current) current.counted = true;
        }

        return {
            start: start, observe: observe, reset: reset,
            rearm: rearm, markCounted: markCounted
        };
    }

    function recordListen(stats, event, now) {
        var next = normalizeStats(stats);
        if (!event || event.musicId == null) return next;
        var musicId = sanitizeKey(event.musicId);
        if (!musicId) return next;
        var at = isFiniteNumber(now) && now > 0 ? now : Date.now();

        var song = next.songs[musicId] || { c: 0, last: 0 };
        song.c += 1;
        song.last = at;
        next.songs[musicId] = song;

        var unit = sanitizeKey(event.unit);
        if (unit) bumpCount(next.units, unit);

        var seenChars = Object.create(null);
        (Array.isArray(event.characters) ? event.characters : []).forEach(function (key) {
            var cleanKey = sanitizeKey(key);
            if (!cleanKey || seenChars[cleanKey]) return;
            seenChars[cleanKey] = true;
            bumpCount(next.chars, cleanKey);
        });

        creatorKeysOf(event.creators).forEach(function (key) {
            bumpCount(next.creators, key);
        });

        next.recent = [musicId].concat(next.recent.filter(function (id) {
            return id !== musicId;
        })).slice(0, RECENT_LIMIT);
        next.total += 1;
        return next;
    }

    function playCountOf(stats, musicId) {
        var entry = stats && stats.songs ? stats.songs[String(musicId)] : null;
        return entry ? sanitizeCount(entry.c) : 0;
    }

    function affinityOf(stats, candidate) {
        var unitCount = candidate.unit ? sanitizeCount(stats.units[candidate.unit]) : 0;
        var chars = Array.isArray(candidate.characters) ? candidate.characters : [];
        var charScore = 0;
        chars.forEach(function (key) {
            charScore += Math.log1p(sanitizeCount(stats.chars[key]));
        });
        if (chars.length > 1) charScore /= Math.sqrt(chars.length);
        var creators = creatorKeysOf(candidate.creators);
        var creatorScore = 0;
        creators.forEach(function (key) {
            creatorScore += Math.log1p(sanitizeCount(stats.creators[key]));
        });
        if (creators.length > 1) creatorScore /= Math.sqrt(creators.length);
        return Math.log1p(unitCount) * 1.4 + charScore + creatorScore * 1.2;
    }

    function selectRecommendations(options) {
        var opts = options || {};
        var stats = normalizeStats(opts.stats);
        var count = isFiniteNumber(opts.count) && opts.count > 0
            ? Math.floor(opts.count) : 5;
        var random = typeof opts.random === 'function' ? opts.random : Math.random;
        var excluded = {};
        (Array.isArray(opts.excludeIds) ? opts.excludeIds : []).forEach(function (id) {
            excluded[String(id)] = true;
        });
        var allCandidates = (Array.isArray(opts.candidates) ? opts.candidates : [])
            .filter(function (candidate) {
                return candidate && candidate.id != null && !excluded[String(candidate.id)];
            });
        var recentExcluded = {};
        stats.recent.slice(0, RECENT_EXCLUDE_COUNT).forEach(function (id) {
            recentExcluded[String(id)] = true;
        });
        var candidates = allCandidates.filter(function (candidate) {
            return !recentExcluded[String(candidate.id)];
        });
        // Recent exclusion is a preference, not a hard rule: relax it
        // when it would leave too few candidates. Explicit exclusions
        // (e.g. the currently playing track) always apply.
        if (candidates.length < count) candidates = allCandidates;
        if (candidates.length === 0) return [];

        var selected = [];
        var selectedIds = {};
        var selectedUnits = {};

        function take(candidate) {
            selected.push(candidate);
            selectedIds[String(candidate.id)] = true;
            if (candidate.unit) {
                selectedUnits[candidate.unit] = (selectedUnits[candidate.unit] || 0) + 1;
            }
        }

        if (stats.total <= 0) {
            // No history yet: half newest tracks, half unit-diverse random.
            var byNewest = candidates.slice().sort(function (a, b) {
                return (b.publishedAt || 0) - (a.publishedAt || 0);
            });
            var newestCount = Math.min(byNewest.length, Math.ceil(count / 2));
            byNewest.slice(0, newestCount).forEach(take);
            var rest = candidates.filter(function (candidate) {
                return !selectedIds[String(candidate.id)];
            });
            while (selected.length < count && rest.length > 0) {
                var bestIndex = -1;
                var bestScore = -Infinity;
                rest.forEach(function (candidate, index) {
                    var unitPenalty = candidate.unit
                        ? (selectedUnits[candidate.unit] || 0) * 0.6 : 0;
                    var score = random() - unitPenalty;
                    if (score > bestScore) {
                        bestScore = score;
                        bestIndex = index;
                    }
                });
                take(rest.splice(bestIndex, 1)[0]);
            }
            return selected;
        }

        var maxAffinity = 0;
        var scored = candidates.map(function (candidate) {
            var affinity = affinityOf(stats, candidate);
            if (affinity > maxAffinity) maxAffinity = affinity;
            return { candidate: candidate, affinity: affinity };
        });

        while (selected.length < count && scored.length > 0) {
            var bestIdx = -1;
            var best = -Infinity;
            scored.forEach(function (entry, index) {
                var candidate = entry.candidate;
                var affinityNorm = maxAffinity > 0 ? entry.affinity / maxAffinity : 0;
                var plays = playCountOf(stats, candidate.id);
                // Fewer plays score higher, smoothly: 0 plays -> 2.4,
                // 1 -> 1.2, 3 -> 0.6, 9 -> 0.24. Never a hard cutoff.
                var novelty = 2.4 / (1 + plays);
                var unitPenalty = candidate.unit
                    ? (selectedUnits[candidate.unit] || 0) * 0.35 : 0;
                var score = affinityNorm * 3 + novelty - unitPenalty + random() * 0.35;
                if (score > best) {
                    best = score;
                    bestIdx = index;
                }
            });
            take(scored.splice(bestIdx, 1)[0].candidate);
        }
        return selected;
    }

    var api = {
        STORAGE_KEY: STORAGE_KEY,
        RECENT_LIMIT: RECENT_LIMIT,
        emptyStats: emptyStats,
        normalizeStats: normalizeStats,
        parseStats: parseStats,
        serializeStats: serializeStats,
        listenThresholdSeconds: listenThresholdSeconds,
        createListenTracker: createListenTracker,
        recordListen: recordListen,
        playCountOf: playCountOf,
        creatorKeysOf: creatorKeysOf,
        selectRecommendations: selectRecommendations
    };

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    }
    global.Recommendations = api;
})(typeof window !== 'undefined' ? window : globalThis);
