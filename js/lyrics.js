/*
 * Lyrics for Sekai Music DB.
 *
 * Fetches song lyrics published by Uni PJSK Viewer
 * (https://jp-master.unipjsk.com/lyrics/) and normalises the two published
 * formats ("lrc" and "bilingual_json") into one display model with line and
 * per-character timing, ruby readings and per-vocal singer assignments
 * (歌詞割). This module is DOM-free and playback-free: it never touches the
 * audio element, speech, or UI, so a slow or failed lyrics fetch cannot
 * block track transitions. Fetch is injectable for Node unit tests
 * (tests/lyrics.test.mjs).
 *
 * Uni sends no Access-Control-Allow-Origin for this site's origin, so a
 * direct fetch is blocked by CORS in production. Each resource is therefore
 * fetched through a chain of routes: direct first (fastest if Uni ever
 * allows CORS), then public CORS proxies in order. Only the lyrics JSON URL
 * is handed to a proxy, never credentials. A route counts as successful
 * only when the response parses as JSON and passes the same shape
 * validation as a direct response (proxies may answer with HTML error
 * pages); the last route that succeeded is tried first next time.
 *
 * Published shape (verified 2026-12-08):
 *   GET /lyrics/version.json -> { v: 1, songs: { "<musicId>": "<16 hex>" } }
 *   GET /lyrics/{musicId}.{hash}.json -> one song resource. Songs missing
 *   from the index have no lyrics. The hash is a content hash, so a
 *   republished song is a new URL and the resource itself is immutable.
 *   Common fields: musicId, duration (seconds), vocalId (the reference
 *   rendition), assetbundle, format, credits, sources
 *   ([[url, license, licenseUrl]], mainly Sekaipedia CC BY-SA 4.0).
 *   "lrc": lrc / translationLrc (same time tags), wordLines (per-character
 *   timing), rubyLines, romajiLines, lineTimings; usually no singers.
 *   "bilingual_json": performers + lines carrying translation, singer
 *   segments, words, ruby and romaji inline.
 *   "versions" (optional): other renditions as diffs against the reference
 *   rendition's row list; every rendition shares the same timeline.
 */
(function (global) {
    'use strict';

    var DEFAULT_BASE_URL = 'https://jp-master.unipjsk.com/lyrics';
    var INDEX_TTL_MS = 60000;
    // Per route attempt, so a dead route cannot stall the whole chain.
    var FETCH_TIMEOUT_MS = 8000;
    // Public CORS proxies, tried in order after the direct route. "{url}"
    // is replaced with the percent-encoded target URL, "{raw}" with the
    // target URL as-is (for proxies that take it as a path suffix).
    // cors.dev first: verified working 2026-12-08, while AllOrigins
    // answered 520 and cors.lol was rate-limited at that time.
    var DEFAULT_PROXIES = [
        'https://proxy.cors.dev/{raw}',
        'https://api.allorigins.win/raw?url={url}',
        'https://api.cors.lol/?url={url}'
    ];
    var HASH_PATTERN = /^[a-f0-9]{16}$/;
    // Rows whose cues start this close together were written for one moment.
    var SAME_CUE_SEC = 0.05;
    // Word-timed lines overlapping more than this are sung together.
    var SHARED_SINGING_SEC = 0.1;

    function isObject(value) {
        return !!value && typeof value === 'object' && !Array.isArray(value);
    }

    function isFiniteNumber(value) {
        return typeof value === 'number' && isFinite(value);
    }

    function asArray(value) {
        return Array.isArray(value) ? value : [];
    }

    /* ---------------------------------------------------------- fetching */

    function createLyricsClient(options) {
        var opts = isObject(options) ? options : {};
        var fetchImpl = typeof opts.fetchImpl === 'function'
            ? opts.fetchImpl
            : (typeof fetch === 'function' ? fetch : null);
        var baseUrl = String(opts.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, '');
        var indexTtlMs = isFiniteNumber(opts.indexTtlMs) ? opts.indexTtlMs : INDEX_TTL_MS;
        var timeoutMs = isFiniteNumber(opts.timeoutMs) ? opts.timeoutMs : FETCH_TIMEOUT_MS;
        var now = typeof opts.now === 'function' ? opts.now : function () { return Date.now(); };
        // Route 0 is the direct URL; the rest wrap it in a CORS proxy.
        // Callers may inject their own proxy templates (or [] to disable).
        var proxies = Array.isArray(opts.proxies)
            ? opts.proxies.filter(function (p) { return typeof p === 'string' && p; })
            : DEFAULT_PROXIES.slice();
        var routeCount = proxies.length + 1;
        var preferredRoute = 0; // last route that succeeded

        var indexEntry = null; // { at, request } last index load attempt
        var resources = new Map(); // "<musicId>.<hash>" -> Promise<payload>
        var lookups = new Map(); // musicId -> Promise<payload|null>

        function routeUrl(route, targetUrl) {
            if (route === 0) return targetUrl;
            var template = proxies[route - 1];
            if (template.indexOf('{url}') >= 0) {
                return template.split('{url}').join(encodeURIComponent(targetUrl));
            }
            if (template.indexOf('{raw}') >= 0) {
                return template.split('{raw}').join(targetUrl);
            }
            return template + targetUrl;
        }

        function fetchJsonOnce(url, cacheMode) {
            var init = { credentials: 'omit', cache: cacheMode };
            var timer = null;
            if (typeof AbortController !== 'undefined' && timeoutMs > 0) {
                var controller = new AbortController();
                init.signal = controller.signal;
                timer = setTimeout(function () { controller.abort(); }, timeoutMs);
                if (timer && typeof timer.unref === 'function') timer.unref();
            }
            var request;
            try {
                request = Promise.resolve(fetchImpl(url, init));
            } catch (error) {
                request = Promise.reject(error);
            }
            return request.then(function (response) {
                if (!response || !response.ok) {
                    throw new Error('Lyrics: HTTP ' + (response ? response.status : 'no response'));
                }
                return response.json();
            }).then(function (data) {
                if (timer) clearTimeout(timer);
                return data;
            }, function (error) {
                if (timer) clearTimeout(timer);
                throw error;
            });
        }

        // Fetch one resource through the route chain. `validate(data)` must
        // throw for anything that is not the expected JSON shape, so an
        // HTML error page or a wrong document from a proxy falls through
        // to the next route instead of being accepted. The route that
        // succeeded is preferred for the next resource.
        function fetchJson(path, cacheMode, validate) {
            if (!fetchImpl) return Promise.reject(new Error('Lyrics: fetch unavailable'));
            var targetUrl = baseUrl + '/' + path;
            var order = [preferredRoute];
            for (var i = 0; i < routeCount; i++) {
                if (i !== preferredRoute) order.push(i);
            }
            var lastError = null;
            var validationError = null;
            function attempt(index) {
                if (index >= order.length) {
                    // A shape mismatch is more informative than a later
                    // transport failure, so surface it if one occurred.
                    throw validationError || lastError ||
                        new Error('Lyrics: fetch failed');
                }
                var route = order[index];
                return fetchJsonOnce(routeUrl(route, targetUrl), cacheMode)
                    .then(function (data) {
                        validate(data);
                        preferredRoute = route;
                        return data;
                    })
                    .catch(function (error) {
                        lastError = error;
                        if (!validationError && error && error.lyricsValidation) {
                            validationError = error;
                        }
                        return attempt(index + 1);
                    });
            }
            return attempt(0);
        }

        function validationFailure(message) {
            var error = new Error(message);
            error.lyricsValidation = true;
            return error;
        }

        // The index is small and revalidated at most once per TTL; a failed
        // re-read keeps serving the last good index instead of failing every
        // song, and only a failed first read rejects.
        function loadIndex() {
            if (indexEntry && now() - indexEntry.at < indexTtlMs) return indexEntry.request;
            var previous = indexEntry;
            var entry = { at: now(), request: null };
            entry.request = fetchJson('version.json', 'no-cache', function (data) {
                if (!isObject(data) || !isObject(data.songs)) {
                    throw validationFailure('Lyrics: invalid index');
                }
            }).catch(function (error) {
                if (indexEntry === entry) indexEntry = previous;
                if (previous) return previous.request;
                throw error;
            });
            indexEntry = entry;
            return entry.request;
        }

        // Resolves to the published payload, or null when the song has no
        // lyrics in the index. Concurrent calls for one song share a lookup,
        // and each content-hashed resource is fetched at most once.
        function loadSongLyrics(musicId) {
            var id = Number(musicId);
            if (!Number.isInteger(id) || id <= 0) {
                return Promise.reject(new Error('Lyrics: invalid musicId'));
            }
            var inflight = lookups.get(id);
            if (inflight) return inflight;
            var task = loadIndex().then(function (index) {
                var hash = index.songs[String(id)];
                if (hash == null) return null;
                if (typeof hash !== 'string' || !HASH_PATTERN.test(hash)) {
                    throw new Error('Lyrics: invalid version hash');
                }
                var key = id + '.' + hash;
                var resource = resources.get(key);
                if (resource) {
                    // Refresh LRU order; payloads are kept for reuse but
                    // bounded so a long session cannot accumulate every
                    // song ever played.
                    resources.delete(key);
                    resources.set(key, resource);
                }
                if (!resource) {
                    resource = fetchJson(key + '.json', 'default', function (data) {
                        if (!isObject(data) || Number(data.musicId) !== id ||
                                !isFiniteNumber(data.duration) || data.duration < 0 ||
                                (data.format !== 'lrc' && data.format !== 'bilingual_json') ||
                                (data.format === 'lrc' && typeof data.lrc !== 'string') ||
                                (data.format === 'bilingual_json' && !Array.isArray(data.lines))) {
                            throw validationFailure('Lyrics: invalid payload');
                        }
                    });
                    resources.set(key, resource);
                    while (resources.size > 24) {
                        resources.delete(resources.keys().next().value);
                    }
                    resource.catch(function () {
                        if (resources.get(key) === resource) resources.delete(key);
                    });
                }
                return resource;
            });
            lookups.set(id, task);
            task.then(function () {
                if (lookups.get(id) === task) lookups.delete(id);
            }, function () {
                if (lookups.get(id) === task) lookups.delete(id);
            });
            return task;
        }

        return { loadSongLyrics: loadSongLyrics };
    }

    /* --------------------------------------------------------- LRC rows */

    // Every time tag of a row with text, in tag order. A tag with no text is
    // still a cue: singing stops there, so it ends the row before it. Rows
    // may carry several tags (repeated lines) and metadata tags such as
    // [ti:...] / [re:...] never match the numeric time pattern.
    function lrcRows(text, duration) {
        var rows = [];
        var cues = [];
        String(text == null ? '' : text).split(/\r?\n/).forEach(function (raw) {
            var stamps = [];
            var pattern = /\[(\d+):(\d+(?:\.\d+)?)\]/g;
            var match;
            while ((match = pattern.exec(raw))) {
                stamps.push(Number(match[1]) * 60 + Number(match[2]));
            }
            if (!stamps.length) return;
            var content = raw.replace(/\[\d+:\d+(?:\.\d+)?\]/g, '').trim();
            stamps.forEach(function (start) {
                if (start < 0 || start > duration) return;
                cues.push(start);
                if (content) {
                    rows.push({ cueStart: start, start: start, end: duration, text: content });
                }
            });
        });
        rows.sort(function (a, b) { return a.cueStart - b.cueStart; });
        cues.sort(function (a, b) { return a - b; });
        rows.forEach(function (row) {
            var next = null;
            for (var i = 0; i < cues.length; i++) {
                if (cues[i] > row.cueStart) { next = cues[i]; break; }
            }
            row.end = next == null ? duration : next;
        });
        return rows;
    }

    function sameCue(entry, row) {
        return isObject(entry) && isFiniteNumber(entry.cueStart) &&
            Math.abs(entry.cueStart - row.cueStart) < 0.001 && entry.text === row.text;
    }

    function findCued(list, row) {
        var items = asArray(list);
        for (var i = 0; i < items.length; i++) {
            if (sameCue(items[i], row)) return items[i];
        }
        return null;
    }

    // The reference rendition's rows as written, before display merging:
    // "versions" singer diffs address rows of exactly this list.
    function defaultRows(payload) {
        if (payload.format !== 'lrc') {
            return asArray(payload.lines).filter(isObject).map(function (line) {
                return Object.assign({}, line);
            });
        }
        var rows = lrcRows(payload.lrc, payload.duration);
        // A translation row sits under the time tag of the row it translates;
        // a row without one has no translation (never carried over).
        lrcRows(payload.translationLrc, payload.duration).forEach(function (cue) {
            for (var i = 0; i < rows.length; i++) {
                if (Math.abs(rows[i].cueStart - cue.cueStart) < 0.001) {
                    rows[i].translation = rows[i].translation
                        ? rows[i].translation + ' ' + cue.text : cue.text;
                    break;
                }
            }
        });
        rows.forEach(function (row) {
            var ruby = findCued(payload.rubyLines, row);
            if (ruby) row.ruby = ruby.ruby;
            var romaji = findCued(payload.romajiLines, row);
            if (romaji) {
                row.romaji = romaji.romaji;
                if (romaji.source) row.romajiSource = romaji.source;
            }
        });
        return rows;
    }

    /* ------------------------------------------------------- validation */

    function validWords(words, text) {
        if (!Array.isArray(words) || !words.length) return null;
        var previousTo = 0;
        for (var i = 0; i < words.length; i++) {
            var w = words[i];
            if (!isObject(w) || !Number.isInteger(w.from) || !Number.isInteger(w.to) ||
                    w.from < previousTo || w.to <= w.from || w.to > text.length ||
                    !isFiniteNumber(w.start) || !isFiniteNumber(w.end) ||
                    w.start < 0 || w.end < w.start) {
                return null;
            }
            previousTo = w.to;
        }
        return words.map(function (w) {
            return { from: w.from, to: w.to, start: w.start, end: w.end };
        });
    }

    function validRuby(ruby, text) {
        if (!Array.isArray(ruby) || !ruby.length) return null;
        var kept = ruby.filter(function (r) {
            return isObject(r) && Number.isInteger(r.from) && Number.isInteger(r.to) &&
                r.from >= 0 && r.to > r.from && r.to <= text.length &&
                typeof r.reading === 'string' && r.reading.trim();
        }).sort(function (a, b) { return a.from - b.from; });
        var result = [];
        var previousTo = 0;
        kept.forEach(function (r) {
            if (r.from < previousTo) return; // overlapping reading: drop it
            previousTo = r.to;
            result.push({ from: r.from, to: r.to, reading: r.reading });
        });
        return result.length ? result : null;
    }

    function validPerformerIds(ids) {
        if (!Array.isArray(ids)) return null;
        var result = ids.filter(function (id) {
            return typeof id === 'string' && id.length > 0;
        });
        return result.length ? result : null;
    }

    // Singer segments must spell out the whole line, otherwise they cannot
    // be placed on it and are dropped (the line still shows, uncoloured).
    function validSegments(segments, text) {
        if (!Array.isArray(segments) || !segments.length) return null;
        var joined = '';
        var result = [];
        for (var i = 0; i < segments.length; i++) {
            var segment = segments[i];
            if (!isObject(segment) || typeof segment.text !== 'string') return null;
            joined += segment.text;
            result.push({
                text: segment.text,
                performerIds: validPerformerIds(segment.performerIds) || []
            });
        }
        return joined === text ? result : null;
    }

    function sanitizePerformers(performers) {
        return asArray(performers).filter(function (p) {
            return isObject(p) && typeof p.performerId === 'string' && p.performerId &&
                typeof p.name === 'string' && p.name;
        }).map(function (p) {
            var performer = { performerId: p.performerId, name: p.name };
            if (Number.isInteger(p.characterId)) performer.characterId = p.characterId;
            if (Number.isInteger(p.outsideCharacterId)) {
                performer.outsideCharacterId = p.outsideCharacterId;
            }
            if (typeof p.color === 'string' && /^#[0-9a-f]{3,8}$/i.test(p.color.trim())) {
                performer.color = p.color.trim();
            }
            return performer;
        });
    }

    function sanitizeSources(sources) {
        return asArray(sources).filter(function (source) {
            return Array.isArray(source) && typeof source[0] === 'string' && source[0];
        }).map(function (source) {
            return [
                source[0],
                typeof source[1] === 'string' ? source[1] : null,
                typeof source[2] === 'string' ? source[2] : null
            ];
        });
    }

    /* -------------------------------------------------- vocal resolution */

    // Which rendition a vocal is: the reference one ('default'), a recorded
    // diff (the version object), or unrecorded (null: timeline and text are
    // shared, but who sings each line is unknown). vocalId decides; the
    // audio assetbundle is only a fallback where ids are missing.
    function findVersion(payload, vocal) {
        if (!isObject(payload)) return null;
        var versions = asArray(payload.versions).filter(isObject);
        var identity = isObject(vocal) ? vocal : {};
        var vocalId = identity.vocalId == null ? null : Number(identity.vocalId);
        var assetbundle = identity.assetbundle ? String(identity.assetbundle) : null;
        if (vocalId != null && isFinite(vocalId)) {
            if (payload.vocalId != null && Number(payload.vocalId) === vocalId) return 'default';
            for (var i = 0; i < versions.length; i++) {
                if (Number(versions[i].vocalId) === vocalId) return versions[i];
            }
            return payload.vocalId == null && assetbundle &&
                payload.assetbundle === assetbundle ? 'default' : null;
        }
        if (!assetbundle) return null;
        if (payload.assetbundle && payload.assetbundle === assetbundle) return 'default';
        for (var j = 0; j < versions.length; j++) {
            if (versions[j].assetbundle === assetbundle) return versions[j];
        }
        return null;
    }

    /* ----------------------------------------------------- normalisation */

    function isBacking(text) {
        // Background vocals written wholly in brackets are heard over the
        // main line rather than after it.
        return /^\s*[(（][\s\S]*[)）]\s*$/.test(text);
    }

    function sungSpan(line) {
        if (!line.words || !line.words.length) return null;
        var end = line.words[0].end;
        line.words.forEach(function (w) { if (w.end > end) end = w.end; });
        return [line.words[0].start, end];
    }

    // When each line is current. The source often splits one cue across
    // several rows sharing the cue's start/end and lets a line's end run
    // into the next line, which would light several lines at once. Word
    // timing wins: a word-timed row starts with its first unit, an untimed
    // row of the same cue starts once the timed row has been sung, and a
    // line ends when the next non-simultaneous line begins (never before
    // its own units finish). Lines with explicit line timings ("fixed")
    // keep them as published.
    function playbackTiming(lines, fixed) {
        var timed = lines.map(function (line, i) {
            if (fixed.has(line)) return Object.assign({}, line);
            var span = sungSpan(line);
            var result = Object.assign({}, line);
            if (span) {
                result.start = span[0];
                result.end = Math.max(line.end, span[1]);
                return result;
            }
            var start = line.start;
            if (!isBacking(line.text)) {
                for (var k = 0; k < i; k++) {
                    var before = lines[k];
                    var sung = sungSpan(before);
                    if (!sung || isBacking(before.text)) continue;
                    var sameCueRows = Math.abs(before.start - line.start) <= SAME_CUE_SEC &&
                        Math.abs(before.end - line.end) <= SAME_CUE_SEC;
                    var during = line.start >= sung[0] - SAME_CUE_SEC && line.start < sung[1];
                    if (sameCueRows || during) start = Math.max(start, sung[1]);
                }
            }
            result.start = Math.min(line.end, start);
            return result;
        });
        var order = timed.map(function (line, i) { return { line: line, i: i }; })
            .sort(function (a, b) {
                return a.line.start - b.line.start || a.i - b.i;
            });
        var sorted = order.map(function (entry) { return entry.line; });
        sorted.forEach(function (line, i) {
            if (fixed.has(lines[order[i].i])) return;
            var span = sungSpan(line);
            for (var j = i + 1; j < sorted.length && sorted[j].start < line.end; j++) {
                var next = sorted[j];
                if (next.start - line.start <= SAME_CUE_SEC) continue;
                if (isBacking(line.text) || isBacking(next.text)) continue;
                var other = sungSpan(next);
                if (span && other &&
                        Math.min(span[1], other[1]) - Math.max(span[0], other[0]) >
                            SHARED_SINGING_SEC) {
                    continue;
                }
                line.end = Math.min(line.end,
                    Math.max(next.start, span ? span[1] : line.start));
                break;
            }
        });
        return sorted;
    }

    // Rows split out of one cue but timed only as a whole become one line
    // with line breaks inside, keeping each row's singers and readings.
    function mergeSharedCues(lines) {
        var merged = [];
        var i = 0;
        while (i < lines.length) {
            var first = lines[i];
            var j = i + 1;
            while (j < lines.length && !(first.words && first.words.length) &&
                    !(lines[j].words && lines[j].words.length) &&
                    Math.abs(lines[j].start - first.start) <= SAME_CUE_SEC &&
                    Math.abs(lines[j].end - first.end) <= SAME_CUE_SEC) {
                j++;
            }
            merged.push(j - i > 1 ? joinRows(lines.slice(i, j)) : first);
            i = j;
        }
        return merged;
    }

    function joinRows(rows) {
        var line = {
            start: rows[0].start,
            end: Math.max.apply(null, rows.map(function (r) { return r.end; })),
            text: rows.map(function (r) { return r.text; }).join('\n')
        };
        var translation = rows.map(function (r) { return r.translation; })
            .filter(Boolean).join('\n');
        if (translation) line.translation = translation;
        if (rows.some(function (r) { return r.romaji; })) {
            line.romaji = rows.map(function (r) { return r.romaji || ''; }).join('\n');
        }
        if (rows.some(function (r) {
            return (r.segments && r.segments.length) ||
                (r.performerIds && r.performerIds.length);
        })) {
            var segments = [];
            rows.forEach(function (row, n) {
                if (n) segments.push({ text: '\n', performerIds: [] });
                var own = row.segments && row.segments.length
                    ? row.segments
                    : [{ text: row.text, performerIds: row.performerIds || [] }];
                own.forEach(function (s) { segments.push(s); });
                var covered = own.map(function (s) { return s.text; }).join('');
                if (row.text.indexOf(covered) === 0 && covered.length < row.text.length) {
                    segments.push({
                        text: row.text.slice(covered.length), performerIds: []
                    });
                }
            });
            if (segments.map(function (s) { return s.text; }).join('') === line.text) {
                line.segments = segments;
            }
        }
        var offset = 0;
        var ruby = [];
        rows.forEach(function (row) {
            asArray(row.ruby).forEach(function (r) {
                ruby.push({ from: r.from + offset, to: r.to + offset, reading: r.reading });
            });
            offset += row.text.length + 1;
        });
        if (ruby.length) line.ruby = ruby;
        return line;
    }

    function cleanLine(line) {
        var result = { start: line.start, end: line.end, text: line.text };
        if (typeof line.translation === 'string' && line.translation) {
            result.translation = line.translation;
        }
        if (typeof line.romaji === 'string' && line.romaji.trim()) {
            result.romaji = line.romaji;
            if (typeof line.romajiSource === 'string' && line.romajiSource) {
                result.romajiSource = line.romajiSource;
            }
        }
        var words = validWords(line.words, line.text);
        if (words) result.words = words;
        var ruby = validRuby(line.ruby, line.text);
        if (ruby) result.ruby = ruby;
        var segments = validSegments(line.segments, line.text);
        if (segments) result.segments = segments;
        var performerIds = validPerformerIds(line.performerIds);
        if (performerIds) result.performerIds = performerIds;
        return result;
    }

    // Normalise a published payload for one vocal rendition into the common
    // display model. Returns null for a payload that cannot be lyrics.
    function normalizeLyrics(payload, vocal) {
        if (!isObject(payload) || !isFiniteNumber(payload.duration) ||
                (payload.format !== 'lrc' && payload.format !== 'bilingual_json')) {
            return null;
        }
        var match = findVersion(payload, vocal);
        var version = isObject(match) ? match : null;
        var singers = new Map();
        if (version) {
            asArray(version.singers).forEach(function (entry) {
                if (isObject(entry) && Number.isInteger(entry.row)) {
                    singers.set(entry.row, entry);
                }
            });
        }

        var fixed = new Set();
        var rows = defaultRows(payload);
        var lines = rows.map(function (row, index) {
            var line = Object.assign({}, row);
            if (match !== 'default') {
                // Singers belong to the rendition they were written for.
                delete line.segments;
                delete line.performerIds;
                var entry = singers.get(index);
                if (entry) {
                    if (entry.segments) line.segments = entry.segments;
                    if (entry.performerIds) line.performerIds = entry.performerIds;
                    if (typeof entry.text === 'string' && entry.text) {
                        // Different words on this row: the reference readings,
                        // romaji and character timing no longer fit them.
                        line.text = entry.text;
                        delete line.ruby;
                        delete line.romaji;
                        delete line.romajiSource;
                        delete line.words;
                        if (typeof entry.translation === 'string' && entry.translation) {
                            line.translation = entry.translation;
                        } else {
                            delete line.translation;
                        }
                        if (typeof entry.romaji === 'string' && entry.romaji) {
                            line.romaji = entry.romaji;
                        }
                    }
                }
            }
            if (payload.format === 'lrc') {
                // Matched by the original cue tag and text, so a rendition
                // singing different words still gets the row's timing.
                var timed = findCued(payload.wordLines, row);
                var timing = findCued(payload.lineTimings, row);
                if (timed && isFiniteNumber(timed.start) && isFiniteNumber(timed.end)) {
                    if (line.text === row.text && timed.words) line.words = timed.words;
                    line.start = timed.start;
                    line.end = timed.end;
                } else if (timing && isFiniteNumber(timing.start) &&
                        isFiniteNumber(timing.end)) {
                    line.start = timing.start;
                    line.end = timing.end;
                    fixed.add(line);
                }
            }
            return line;
        });

        var cleaned = lines
            .filter(function (line) {
                return isFiniteNumber(line.start) && isFiniteNumber(line.end) &&
                    line.end >= line.start && typeof line.text === 'string' && line.text;
            })
            .map(function (line) {
                // Published timings should never be negative; clamp so a
                // line click cannot seek before the start.
                line.start = Math.max(0, line.start);
                line.end = Math.max(line.start, line.end);
                var result = cleanLine(line);
                if (fixed.has(line)) fixed.add(result);
                return result;
            })
            .sort(function (a, b) { return a.start - b.start; });

        var model = {
            musicId: Number(payload.musicId),
            duration: payload.duration,
            format: payload.format,
            lines: mergeSharedCues(playbackTiming(cleaned, fixed)),
            performers: [],
            credits: isObject(payload.credits) ? Object.assign({}, payload.credits) : {},
            sources: sanitizeSources(payload.sources),
            singersKnown: match !== null
        };
        if (version) {
            model.vocalId = Number(version.vocalId);
            model.assetbundle = version.assetbundle || null;
            if (isFiniteNumber(version.duration) && version.duration > 0) {
                model.duration = version.duration;
            }
            model.performers = sanitizePerformers(version.performers);
        } else if (match === 'default') {
            if (payload.vocalId != null) model.vocalId = Number(payload.vocalId);
            model.assetbundle = payload.assetbundle || null;
            model.performers = sanitizePerformers(payload.performers);
        }
        model.lines.forEach(function (line) { delete line.cueStart; });
        return model;
    }

    // Index of the line current at `time`, or -1 before the first line.
    // Lines are sorted by start.
    function activeLineIndex(lines, time) {
        if (!Array.isArray(lines) || !isFiniteNumber(time)) return -1;
        var started = -1;
        for (var i = 0; i < lines.length; i++) {
            if (lines[i].start <= time) started = i;
            else break;
        }
        // The last line that has started stays current through instrumental
        // gaps until the next line begins.
        return started;
    }

    var api = {
        createLyricsClient: createLyricsClient,
        normalizeLyrics: normalizeLyrics,
        findVersion: findVersion,
        parseLrcRows: lrcRows,
        activeLineIndex: activeLineIndex,
        DEFAULT_BASE_URL: DEFAULT_BASE_URL
    };

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    }
    global.Lyrics = api;
})(typeof window !== 'undefined' ? window : globalThis);
