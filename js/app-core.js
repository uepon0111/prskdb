/*
 * AppCore for Sekai Music DB.
 *
 * Pure, DOM-free logic shared by the single-page app in index.html:
 * search/filter/sort, playlist normalisation and sharing, speech text
 * building, and small formatting/URL helpers. Keeping this logic free of
 * DOM and localStorage access makes it unit-testable in Node
 * (tests/app-core.test.mjs) without changing any user-visible behaviour:
 * every function here preserves the exact semantics the inline script had
 * before the extraction, including storage/share formats and defaults.
 */
(function (global) {
    'use strict';

    var TAG_DEF = [
        { id: 'all', icon: 'apps', label: '全て' },
        { id: 'vocaloid', icon: 'mic', label: 'バチャシン' },
        { id: 'light_music_club', icon: 'music_note', label: 'レオニ' },
        { id: 'idol', icon: 'favorite', label: 'モモジャン' },
        { id: 'street', icon: 'headset', label: 'ビビバス' },
        { id: 'theme_park', icon: 'attractions', label: 'ワンダショ' },
        { id: 'school_refusal', icon: 'nightlight_round', label: 'ニーゴ' },
        { id: 'other', icon: 'more_horiz', label: 'その他' }
    ];

    var WRITTEN_DEF = [
        { id: 'all', icon: 'apps', label: '全て' },
        { id: 'newly', icon: 'new_releases', label: '書き下ろし' },
        { id: 'cover', icon: 'library_music', label: 'カバー' }
    ];

    var DIFF_ORDER = ['easy', 'normal', 'hard', 'expert', 'master', 'append'];
    var SEARCH_OPERATORS = ['and', 'or', 'nand', 'nor'];
    var SORT_KEYS = ['id', 'title', 'publishedAt', 'level'];
    var DEFAULT_PLAYLIST_ID = 'default-all';

    /* ------------------------------------------------------------ text */

    function escapeHTML(value) {
        return String(value == null ? '' : value).replace(/[&<>"']/g, function (c) {
            return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
        });
    }

    // Search normalization is applied to both the index and every query:
    // NFKC (full/half width), lower-case, and hiragana -> katakana.
    function normalizeSearchText(value) {
        return String(value == null ? '' : value)
            .normalize('NFKC')
            .toLowerCase()
            .replace(/[\u3041-\u3096]/g, function (ch) {
                return String.fromCharCode(ch.charCodeAt(0) + 0x60);
            });
    }

    function formatDate(ms) {
        if (!ms) return '-';
        var d = new Date(ms);
        if (isNaN(d.getTime())) return '-';
        function pad(n) { return String(n).padStart(2, '0'); }
        return d.getFullYear() + '/' + pad(d.getMonth() + 1) + '/' + pad(d.getDate()) +
            ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
    }

    function formatTime(sec) {
        if (isNaN(sec) || !isFinite(sec) || sec < 0) return '0:00';
        var m = Math.floor(sec / 60);
        var s = Math.floor(sec % 60);
        return m + ':' + s.toString().padStart(2, '0');
    }

    function formatSpeechDate(ms) {
        if (!ms) return '未設定';
        var d = new Date(ms);
        if (isNaN(d.getTime())) return '未設定';
        return d.getFullYear() + '年' + (d.getMonth() + 1) + '月' + d.getDate() + '日 ' +
            d.getHours() + '時' + d.getMinutes() + '分';
    }

    /* ------------------------------------------------------------- URL */

    function jacketUrl(assetBase, id, placeholder) {
        var numericId = Number(id);
        if (!Number.isFinite(numericId) || numericId <= 0) return placeholder;
        var pad = String(Math.trunc(numericId)).padStart(3, '0');
        return assetBase + '/music/jacket/jacket_s_' + pad + '/jacket_s_' + pad + '.webp';
    }

    function characterImageUrl(assetBase, characterId) {
        return assetBase + '/character/character_sd_l/chr_sp_' +
            encodeURIComponent(String(characterId == null ? '' : characterId)) + '.webp';
    }

    function audioUrl(assetBase, vocal) {
        var name = vocal && vocal.assetbundleName ? String(vocal.assetbundleName).trim() : '';
        if (!name) return '';
        var encoded = encodeURIComponent(name);
        return assetBase + '/music/long/' + encoded + '/' + encoded + '.mp3';
    }

    /* ------------------------------------------- Uni fallback asset URLs */
    // Alternative source (Uni PJSK Viewer assets) used only when the
    // primary asset server cannot serve a jacket / character image /
    // audio file. Paths mirror the Uni frontend's own URL rules.

    function uniJacketUrl(assetBase, id, placeholder) {
        var numericId = Number(id);
        if (!Number.isFinite(numericId) || numericId <= 0) return placeholder;
        var pad = String(Math.trunc(numericId)).padStart(3, '0');
        return assetBase + '/startapp/music/jacket/jacket_s_' + pad +
            '/jacket_s_' + pad + '.webp';
    }

    function uniCharacterImageUrl(assetBase, characterId) {
        // Uni serves character images as PNG only (no WebP variant).
        return assetBase + '/startapp/character/character_sd_l/chr_sp_' +
            encodeURIComponent(String(characterId == null ? '' : characterId)) + '.png';
    }

    function uniAudioUrl(assetBase, vocal) {
        var name = vocal && vocal.assetbundleName ? String(vocal.assetbundleName).trim() : '';
        if (!name) return '';
        var encoded = encodeURIComponent(name);
        return assetBase + '/ondemand/music/long/' + encoded + '/' + encoded + '.mp3';
    }

    /*
     * Next URL to try when an <img> fails to load, or null when the chain
     * is exhausted (caller then shows the placeholder):
     *   jacket:    primary webp -> Uni webp -> Uni png -> primary retry
     *   character: primary webp -> Uni png -> primary retry
     * The final primary retry carries a cache-buster so a transient
     * primary failure still gets one more chance after the Uni detour.
     */
    function nextImageFallbackUrl(currentUrl, primaryBase, uniBase, nowMs) {
        var url = String(currentUrl || '');
        if (!url || url.indexOf('data:') === 0) return null;
        var stamp = Number.isFinite(nowMs) ? Math.trunc(nowMs) : 0;
        var m = url.match(/\/startapp\/music\/jacket\/(jacket_s_\d+)\/\1\.webp$/);
        if (m) return uniBase + '/startapp/music/jacket/' + m[1] + '/' + m[1] + '.png';
        m = url.match(/\/startapp\/music\/jacket\/(jacket_s_\d+)\/\1\.png$/);
        if (m) {
            return primaryBase + '/music/jacket/' + m[1] + '/' + m[1] + '.webp?t=' + stamp;
        }
        m = url.match(/\/music\/jacket\/(jacket_s_\d+)\/\1\.webp$/);
        if (m) return uniBase + '/startapp/music/jacket/' + m[1] + '/' + m[1] + '.webp';
        m = url.match(/\/startapp\/character\/character_sd_l\/(chr_sp_[^/.?]+)\.png$/);
        if (m) {
            return primaryBase + '/character/character_sd_l/' + m[1] + '.webp?t=' + stamp;
        }
        m = url.match(/\/character\/character_sd_l\/(chr_sp_[^/.?]+)\.webp$/);
        if (m) return uniBase + '/startapp/character/character_sd_l/' + m[1] + '.png';
        return null;
    }

    var VIDEO_HOSTS = [
        'youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com',
        'youtu.be', 'youtube-nocookie.com', 'www.youtube-nocookie.com'
    ];

    function safeVideoUrl(value) {
        try {
            var url = new URL(String(value || ''));
            if (url.protocol !== 'https:' || VIDEO_HOSTS.indexOf(url.hostname.toLowerCase()) < 0) {
                return null;
            }
            return url;
        } catch (e) {
            return null;
        }
    }

    /* ---------------------------------------------------------- vocals */

    function normalizeDefaultVocalPref(value) {
        return value === 'virtual_singer' ? 'virtual_singer' : 'sekai';
    }

    function defaultVocal(mVocals, pref) {
        if (!mVocals || mVocals.length === 0) return null;
        var target = null;
        for (var i = 0; i < mVocals.length; i++) {
            if (mVocals[i].musicVocalType === pref) { target = mVocals[i]; break; }
        }
        return target || mVocals[0];
    }

    // Names of the characters singing in one vocal version. Missing
    // characters are skipped (the modal selector shows 'Unknown' instead;
    // see vocalCharacterEntries).
    function vocalCharacterNames(vocal, gameCharMap, outsideCharMap) {
        var names = [];
        var characters = vocal && Array.isArray(vocal.characters) ? vocal.characters : [];
        characters.forEach(function (c) {
            if (!c || typeof c !== 'object') return;
            if (c.characterType === 'game_character') {
                var gc = gameCharMap.get(c.characterId);
                var name = gc ? String(gc.firstName || '') + String(gc.givenName || '') : '';
                if (name) names.push(name);
            } else {
                var oc = outsideCharMap.get(c.characterId);
                if (oc && oc.name) names.push(oc.name);
            }
        });
        return names.filter(Boolean);
    }

    // One entry per character in a vocal version, for icon+name rendering.
    // Unlike vocalCharacterNames, unknown characters keep the 'Unknown'
    // label the detail modal has always shown.
    function vocalCharacterEntries(vocal, gameCharMap, outsideCharMap) {
        var entries = [];
        var characters = vocal && Array.isArray(vocal.characters) ? vocal.characters : [];
        characters.forEach(function (c) {
            if (!c || typeof c !== 'object') return;
            if (c.characterType === 'game_character') {
                var gc = gameCharMap.get(c.characterId);
                entries.push({
                    isGame: true,
                    characterId: c.characterId,
                    name: gc ? String(gc.firstName || '') + String(gc.givenName || '') : 'Unknown'
                });
            } else {
                var oc = outsideCharMap.get(c.characterId);
                entries.push({
                    isGame: false,
                    characterId: c.characterId,
                    name: oc && oc.name ? oc.name : 'Unknown'
                });
            }
        });
        return entries;
    }

    /* ----------------------------------------------------- filter state */

    // One filter/sort condition set. The list view and the player view each
    // own an "active" state plus a "draft" state edited in the panel; the
    // shape is identical to the fields stored per playlist.
    function createFilterState(overrides) {
        var state = {
            searchTerm: '',
            searchOperator: 'and',
            publishedFrom: '',
            publishedTo: '',
            activeTag: new Set(),
            activeWritten: 'all',
            selectedChars: new Set(),
            sortKey: 'publishedAt',
            sortOrder: 'desc',
            sortDiff: 'easy'
        };
        if (overrides) copyFilterState(state, overrides);
        return state;
    }

    function copyFilterState(target, source) {
        target.searchTerm = source.searchTerm || '';
        target.searchOperator = SEARCH_OPERATORS.indexOf(source.searchOperator) >= 0
            ? source.searchOperator : 'and';
        target.publishedFrom = source.publishedFrom || '';
        target.publishedTo = source.publishedTo || '';
        target.activeTag = new Set(Array.isArray(source.activeTag) || source.activeTag instanceof Set
            ? source.activeTag : []);
        target.activeWritten = ['all', 'newly', 'cover'].indexOf(source.activeWritten) >= 0
            ? source.activeWritten : 'all';
        target.selectedChars = new Set(Array.isArray(source.selectedChars) || source.selectedChars instanceof Set
            ? source.selectedChars : []);
        target.sortKey = SORT_KEYS.indexOf(source.sortKey) >= 0 ? source.sortKey : 'publishedAt';
        target.sortOrder = source.sortOrder === 'asc' ? 'asc' : 'desc';
        target.sortDiff = DIFF_ORDER.indexOf(source.sortDiff) >= 0 ? source.sortDiff : 'easy';
        return target;
    }

    function cloneFilterState(state) {
        return copyFilterState(createFilterState(), state);
    }

    function resetFilterState(state) {
        return copyFilterState(state, createFilterState());
    }

    function filterStateFromPlaylist(playlist) {
        return createFilterState({
            searchTerm: playlist.searchTerm || '',
            searchOperator: playlist.searchOperator || 'and',
            publishedFrom: playlist.publishedFrom || '',
            publishedTo: playlist.publishedTo || '',
            activeTag: playlist.activeTag || [],
            activeWritten: playlist.activeWritten || 'all',
            selectedChars: playlist.selectedChars || [],
            sortKey: playlist.sortKey || 'publishedAt',
            sortOrder: playlist.sortOrder === 'asc' ? 'asc' : 'desc',
            sortDiff: playlist.sortDiff || 'easy'
        });
    }

    function applyFilterStateToPlaylist(state, playlist) {
        playlist.searchTerm = state.searchTerm;
        playlist.searchOperator = state.searchOperator;
        playlist.publishedFrom = state.publishedFrom;
        playlist.publishedTo = state.publishedTo;
        playlist.activeTag = Array.from(state.activeTag);
        playlist.activeWritten = state.activeWritten;
        playlist.selectedChars = Array.from(state.selectedChars);
        playlist.sortKey = state.sortKey;
        playlist.sortOrder = state.sortOrder;
        playlist.sortDiff = state.sortDiff;
        return playlist;
    }

    function filterCacheKey(state, normalizedSearch) {
        return JSON.stringify([
            String(normalizedSearch || ''),
            SEARCH_OPERATORS.indexOf(state.searchOperator) >= 0 ? state.searchOperator : 'and',
            Array.from(state.activeTag || []).map(String).sort(),
            String(state.activeWritten || 'all'),
            Array.from(state.selectedChars || []).map(String).sort(),
            String(state.sortKey || 'publishedAt'),
            state.sortOrder === 'asc' ? 'asc' : 'desc',
            String(state.sortDiff || 'easy'),
            String(state.publishedFrom || ''),
            String(state.publishedTo || '')
        ]);
    }

    // Tiny LRU over a Map: get() promotes, set() evicts oldest entries.
    function createLruCache(limit) {
        var map = new Map();
        return {
            get: function (key) {
                if (!map.has(key)) return null;
                var value = map.get(key);
                map.delete(key);
                map.set(key, value);
                return value;
            },
            set: function (key, value) {
                map.delete(key);
                map.set(key, value);
                while (map.size > limit) {
                    map.delete(map.keys().next().value);
                }
                return value;
            },
            clear: function () { map.clear(); },
            get size() { return map.size; }
        };
    }

    // Precompute per-music search/filter fields once at load. The derived
    // fields live on the music objects themselves, as before.
    function indexMusics(musics, context) {
        var vocalMap = context.vocalMap;
        var tagMap = context.tagMap;
        var diffMap = context.diffMap;
        var vocalDisplayName = context.vocalDisplayName;
        var musicById = new Map();
        var musicIdSet = new Set();

        musics.forEach(function (m) {
            var id = String(m.id);
            musicById.set(id, m);
            musicIdSet.add(id);
            var textParts = [m.title, m.pronunciation, m.lyricist, m.composer, m.arranger];
            var vocalText = (vocalMap.get(m.id) || []).map(vocalDisplayName).join(' ');
            // Search covers id + vocal names too, exactly like the picker search.
            m._searchText = normalizeSearchText(
                textParts.concat([String(m.id), vocalText])
                    .map(function (v) { return String(v == null ? '' : v); })
                    .join(' ')
            );
            m._sortTitle = String(m.pronunciation || m.title || '');
            m._publishedAt = m.publishedAt || 0;
            m._tagSet = new Set((tagMap.get(m.id) || []).map(String));
            m._vocalCharacterKeySets = (vocalMap.get(m.id) || []).map(function (v) {
                var keys = new Set();
                (Array.isArray(v.characters) ? v.characters : []).forEach(function (c) {
                    if (!c || typeof c !== 'object') return;
                    var type = c.characterType === 'game_character' ? 'game' : 'outside';
                    keys.add(type + '_' + c.characterId);
                });
                return keys;
            });
            m._difficultyLevels = Object.create(null);
            var d = diffMap.get(m.id) || {};
            Object.keys(d).forEach(function (key) {
                m._difficultyLevels[key] = d[key];
            });
            var tagId = (tagMap.get(m.id) || []).find(function (t) { return String(t) !== 'all'; }) || 'other';
            var tagDef = null;
            for (var i = 0; i < TAG_DEF.length; i++) {
                if (TAG_DEF[i].id === tagId) { tagDef = TAG_DEF[i]; break; }
            }
            m._tagLabel = tagDef ? tagDef.label : 'その他';
        });

        return { musicById: musicById, musicIdSet: musicIdSet };
    }

    function tagLabel(music, tagMap) {
        if (music && music._tagLabel) return music._tagLabel;
        var mTags = tagMap.get(music && music.id) || [];
        var tagId = mTags.find(function (t) { return t !== 'all'; }) || 'other';
        for (var i = 0; i < TAG_DEF.length; i++) {
            if (TAG_DEF[i].id === tagId) return TAG_DEF[i].label;
        }
        return 'その他';
    }

    // Filter + sort indexed musics by one filter state. `cache` is an
    // optional LRU from createLruCache; cached arrays are shared and must
    // not be mutated by callers (rendering never does).
    function filterAndSortMusics(musics, state, cache) {
        var normalizedSearch = normalizeSearchText(state.searchTerm).trim();
        var mode = SEARCH_OPERATORS.indexOf(state.searchOperator) >= 0 ? state.searchOperator : 'and';
        var tagsSelected = state.activeTag instanceof Set ? state.activeTag : new Set(state.activeTag || []);
        var charsSelected = state.selectedChars instanceof Set ? state.selectedChars
            : new Set(Array.isArray(state.selectedChars) ? state.selectedChars : []);
        var fromTime = state.publishedFrom
            ? new Date(state.publishedFrom + 'T00:00:00').getTime() : null;
        var toTime = state.publishedTo
            ? new Date(state.publishedTo + 'T23:59:59.999').getTime() : null;
        var terms = normalizedSearch ? normalizedSearch.split(/\s+/).filter(Boolean) : [];
        var tagFiltersActive = tagsSelected.size > 0 && !tagsSelected.has('all');
        var selectedCharKeys = Array.from(charsSelected).map(String);
        var sortKey = state.sortKey;
        var sortOrder = state.sortOrder;
        var sortDiff = state.sortDiff;

        var cacheKey = null;
        if (cache) {
            cacheKey = filterCacheKey(state, normalizedSearch);
            var cached = cache.get(cacheKey);
            if (cached) return cached;
        }

        var filtered = musics.filter(function (m) {
            if (terms.length > 0) {
                var anyMatch = false;
                var allMatch = true;
                for (var i = 0; i < terms.length; i++) {
                    var matched = m._searchText.includes(terms[i]);
                    anyMatch = anyMatch || matched;
                    allMatch = allMatch && matched;
                    if (mode === 'and' && !matched) break;
                    if ((mode === 'or' || mode === 'nor') && matched) break;
                }
                var include = mode === 'and' ? allMatch
                    : mode === 'or' ? anyMatch
                    : mode === 'nand' ? !allMatch : !anyMatch;
                if (!include) return false;
            }

            if (fromTime !== null && m._publishedAt < fromTime) return false;
            if (toTime !== null && m._publishedAt > toTime) return false;

            if (tagFiltersActive) {
                var hasSelectedUnit = false;
                for (var tagId of tagsSelected) {
                    if (m._tagSet.has(String(tagId))) { hasSelectedUnit = true; break; }
                }
                if (!hasSelectedUnit) return false;
            }

            if (state.activeWritten !== 'all') {
                if (state.activeWritten === 'newly' && !m.isNewlyWrittenMusic) return false;
                if (state.activeWritten === 'cover' && m.isNewlyWrittenMusic) return false;
            }

            if (selectedCharKeys.length > 0) {
                // All selected characters must sing in the same vocal version.
                var sameVocalHasAll = (m._vocalCharacterKeySets || []).some(function (keys) {
                    return selectedCharKeys.every(function (charKey) { return keys.has(charKey); });
                });
                if (!sameVocalHasAll) return false;
            }

            if (sortKey === 'level' &&
                !(m._difficultyLevels && m._difficultyLevels[sortDiff])) return false;
            return true;
        });

        filtered.sort(function (a, b) {
            var valA;
            var valB;
            if (sortKey === 'id') { valA = a.id; valB = b.id; }
            else if (sortKey === 'title') { valA = a._sortTitle; valB = b._sortTitle; }
            else if (sortKey === 'level') {
                valA = (a._difficultyLevels && a._difficultyLevels[sortDiff] &&
                    a._difficultyLevels[sortDiff].playLevel) || 0;
                valB = (b._difficultyLevels && b._difficultyLevels[sortDiff] &&
                    b._difficultyLevels[sortDiff].playLevel) || 0;
            } else {
                valA = a._publishedAt;
                valB = b._publishedAt;
            }

            if (valA < valB) return sortOrder === 'asc' ? -1 : 1;
            if (valA > valB) return sortOrder === 'asc' ? 1 : -1;
            // Tie-break: newest first, then smallest id, so ordering is stable.
            if (a._publishedAt !== b._publishedAt) return b._publishedAt - a._publishedAt;
            return (Number(a.id) - Number(b.id)) || String(a.id).localeCompare(String(b.id));
        });

        if (cache) cache.set(cacheKey, filtered);
        return filtered;
    }

    /* -------------------------------------------------------- playlists */

    // A playlist entry is identified by music id + vocal assetbundleName.
    // A JSON key cannot collide whatever the ids contain.
    function makeTrackKey(musicId, vocalOrKey) {
        var vocalKey = vocalOrKey && typeof vocalOrKey === 'object'
            ? String(vocalOrKey.assetbundleName || '')
            : String(vocalOrKey || '');
        return JSON.stringify([String(musicId), vocalKey]);
    }

    function parseTrackKey(key) {
        try {
            var parsed = JSON.parse(String(key));
            if (Array.isArray(parsed) && parsed.length === 2 &&
                parsed[0] != null && parsed[1] != null) {
                return { songId: String(parsed[0]), vocalKey: String(parsed[1]) };
            }
        } catch (e) { /* not a track key */ }
        return null;
    }

    function createPlaylist(fields) {
        fields = fields || {};
        return {
            id: fields.id,
            name: fields.name,
            default: !!fields.default,
            songIds: fields.songIds || [],
            tracks: fields.tracks || [],
            searchTerm: '',
            searchOperator: 'and',
            publishedFrom: '',
            publishedTo: '',
            activeTag: [],
            activeWritten: 'all',
            selectedChars: [],
            sortKey: 'publishedAt',
            sortOrder: 'desc',
            sortDiff: 'easy',
            shuffle: false,
            repeatMode: 'none'
        };
    }

    // context: { dataComplete, musicIdSet, musicById, hasVocal, defaultTrack }
    // When data is incomplete, unknown tracks are preserved instead of being
    // destructively normalised away.
    function normalizeTracks(rawTracks, rawSongIds, context, preserveUnknown) {
        var preserve = preserveUnknown != null ? preserveUnknown : !context.dataComplete;
        var result = [];
        var seen = new Set();
        function addTrack(songId, vocalKey) {
            var sid = String(songId || '');
            var vk = String(vocalKey || '');
            if (!sid || !vk) return;
            if (!preserve) {
                if (!context.musicIdSet.has(sid)) return;
                if (!context.hasVocal(sid, vk)) return;
            }
            var key = makeTrackKey(sid, vk);
            if (seen.has(key)) return;
            seen.add(key);
            result.push({ songId: sid, vocalKey: vk });
        }

        if (Array.isArray(rawTracks)) {
            rawTracks.forEach(function (track) {
                if (!track || typeof track !== 'object') return;
                addTrack(track.songId, track.vocalKey || track.assetbundleName);
            });
        }

        // Legacy songIds-only playlists migrate to each song's default vocal.
        // Unresolvable legacy ids are kept as songIds by the caller when the
        // data is incomplete.
        if (result.length === 0 && Array.isArray(rawSongIds)) {
            rawSongIds.map(String).forEach(function (songId) {
                var music = context.musicById.get(songId);
                if (!music) return;
                var fallback = context.defaultTrack(music);
                if (fallback) addTrack(fallback.songId, fallback.vocalKey);
            });
        }
        return result;
    }

    function normalizePlaylist(raw, index, context) {
        if (!raw || typeof raw !== 'object') return null;
        var now = typeof context.now === 'function' ? context.now() : Date.now();
        var id = raw.id ? String(raw.id) : 'playlist-' + now + '-' + index;
        var isDefault = id === DEFAULT_PLAYLIST_ID || raw.default === true;
        var ids = Array.isArray(raw.songIds) ? raw.songIds.map(String) : [];
        var legacySongIds = Array.from(new Set(ids)).filter(function (songId) {
            return !context.dataComplete || context.musicIdSet.has(songId);
        });
        var tracks = normalizeTracks(raw.tracks, legacySongIds, context);
        var derivedSongIds = Array.from(new Set(tracks.map(function (t) { return String(t.songId); })));
        var songIds = isDefault
            ? context.musics.map(function (m) { return String(m.id); })
            : context.dataComplete
                ? derivedSongIds.filter(function (songId) { return context.musicIdSet.has(songId); })
                : Array.from(new Set(derivedSongIds.concat(legacySongIds)));
        return {
            id: isDefault ? DEFAULT_PLAYLIST_ID : id,
            name: String(raw.name || '').trim() || (isDefault ? '全曲' : '新しい再生リスト'),
            default: isDefault,
            songIds: songIds,
            tracks: tracks,
            searchTerm: String(raw.searchTerm || '').trim(),
            searchOperator: SEARCH_OPERATORS.indexOf(raw.searchOperator) >= 0 ? raw.searchOperator : 'and',
            publishedFrom: String(raw.publishedFrom || ''),
            publishedTo: String(raw.publishedTo || ''),
            activeTag: Array.isArray(raw.activeTag) ? raw.activeTag.map(String).filter(Boolean) : [],
            activeWritten: ['all', 'newly', 'cover'].indexOf(raw.activeWritten) >= 0
                ? raw.activeWritten : 'all',
            selectedChars: Array.isArray(raw.selectedChars)
                ? raw.selectedChars.map(String).filter(Boolean) : [],
            sortKey: SORT_KEYS.indexOf(raw.sortKey) >= 0 ? raw.sortKey : 'publishedAt',
            sortOrder: raw.sortOrder === 'asc' ? 'asc' : 'desc',
            sortDiff: DIFF_ORDER.indexOf(raw.sortDiff) >= 0 ? raw.sortDiff : 'easy',
            shuffle: !!raw.shuffle,
            repeatMode: ['none', 'all', 'one'].indexOf(raw.repeatMode) >= 0 ? raw.repeatMode : 'none'
        };
    }

    /* --------------------------------------------------- playlist share */

    /*
     * Share format v3 (old v1/v2 codes are intentionally unsupported):
     *
     *   "SMP3" + base64url(frame)
     *   frame = flags(1) | storedLength(varint) | crc32(4, big-endian)
     *           | storedPayload
     *   crc32 covers flags + storedLength bytes + storedPayload, so a
     *   truncated code (length mismatch) is distinguishable from a
     *   corrupted/altered one (checksum mismatch) before decompression.
     *   flags bit 0: storedPayload is deflate-raw; otherwise it is the
     *   plain payload. The encoder emits whichever is shorter.
     *
     * Plain payload is a compact binary form: only non-default settings,
     * enum/bitmask values, song ids as delta varints, and vocal keys as
     * dictionary templates where occurrences of the song id (including
     * zero-padded forms) are replaced by placeholders. This is lossless
     * for arbitrary ids/vocal keys/settings strings.
     */
    var SHARE_PREFIX = 'SMP3';
    var SHARE_VERSION = 3;
    var SHARE_MAX_STORED_BYTES = 16 * 1024 * 1024;
    var SHARE_MAX_PLAIN_BYTES = 16 * 1024 * 1024;
    var SHARE_MAX_TRACKS = 1000000;
    var SHARE_MAX_STRING_BYTES = 1024 * 1024;

    function shareError(code, message) {
        var error = new Error(message);
        error.name = 'ShareCodeError';
        error.code = code;
        return error;
    }

    var CRC32_TABLE = null;
    function crc32(bytes) {
        if (!CRC32_TABLE) {
            CRC32_TABLE = new Uint32Array(256);
            for (var n = 0; n < 256; n++) {
                var c = n;
                for (var k = 0; k < 8; k++) {
                    c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
                }
                CRC32_TABLE[n] = c >>> 0;
            }
        }
        var crc = 0xFFFFFFFF;
        for (var i = 0; i < bytes.length; i++) {
            crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xFF] ^ (crc >>> 8);
        }
        return (crc ^ 0xFFFFFFFF) >>> 0;
    }

    function utf8ToBase64(value) {
        var bytes = new TextEncoder().encode(value);
        var binary = '';
        var chunkSize = 0x8000;
        for (var i = 0; i < bytes.length; i += chunkSize) {
            binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
        }
        return btoa(binary);
    }

    function base64ToUtf8(base64) {
        var binary = atob(base64);
        var bytes = new Uint8Array(binary.length);
        for (var i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
        return new TextDecoder().decode(bytes);
    }

    function normalizeBase64Input(value) {
        return String(value || '').replace(/\s+/g, '');
    }

    function bytesToBase64Url(bytes) {
        var binary = '';
        var chunkSize = 0x8000;
        for (var i = 0; i < bytes.length; i += chunkSize) {
            binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
        }
        return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    }

    function base64UrlToBytes(text) {
        var base64 = text.replace(/-/g, '+').replace(/_/g, '/');
        while (base64.length % 4 !== 0) base64 += '=';
        var binary;
        try {
            binary = atob(base64);
        } catch (e) {
            throw shareError('format', 'invalid base64url');
        }
        var bytes = new Uint8Array(binary.length);
        for (var i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
        return bytes;
    }

    /* Byte writer/reader with unsigned LEB128 varints. */
    function createByteWriter() {
        var bytes = [];
        return {
            byte: function (value) { bytes.push(value & 0xFF); },
            bytes: function (value) {
                for (var i = 0; i < value.length; i++) bytes.push(value[i] & 0xFF);
            },
            varint: function (value) {
                var v = value;
                do {
                    var b = v % 128;
                    v = Math.floor(v / 128);
                    bytes.push(v > 0 ? b + 128 : b);
                } while (v > 0);
            },
            string: function (value) {
                var encoded = new TextEncoder().encode(String(value == null ? '' : value));
                this.varint(encoded.length);
                this.bytes(encoded);
            },
            finish: function () { return Uint8Array.from(bytes); }
        };
    }

    function createByteReader(bytes) {
        var pos = 0;
        return {
            get pos() { return pos; },
            get remaining() { return bytes.length - pos; },
            byte: function () {
                if (pos >= bytes.length) throw shareError('truncated', 'unexpected end');
                return bytes[pos++];
            },
            bytes: function (length) {
                if (!Number.isSafeInteger(length) || length < 0) {
                    throw shareError('invalid', 'invalid byte length');
                }
                if (length > bytes.length - pos) {
                    throw shareError('truncated', 'unexpected end');
                }
                var out = bytes.subarray(pos, pos + length);
                pos += length;
                return out;
            },
            varint: function () {
                var result = 0;
                var multiplier = 1;
                for (var i = 0; i < 8; i++) {
                    if (pos >= bytes.length) throw shareError('truncated', 'unexpected end');
                    var b = bytes[pos++];
                    result += (b & 0x7F) * multiplier;
                    if (!Number.isSafeInteger(result)) {
                        throw shareError('invalid', 'varint too large');
                    }
                    if ((b & 0x80) === 0) {
                        // Reject non-canonical (overlong) encodings: they can
                        // only come from alteration or a foreign encoder.
                        var canonical = 1;
                        var v = result;
                        while (v >= 128) { canonical++; v = Math.floor(v / 128); }
                        if (canonical !== i + 1) {
                            throw shareError('invalid', 'non-canonical varint');
                        }
                        return result;
                    }
                    multiplier *= 128;
                }
                throw shareError('invalid', 'varint too long');
            },
            string: function () {
                var length = this.varint();
                if (length > SHARE_MAX_STRING_BYTES) {
                    throw shareError('invalid', 'string too long');
                }
                var encoded = this.bytes(length);
                try {
                    return new TextDecoder('utf-8', { fatal: true }).decode(encoded);
                } catch (e) {
                    throw shareError('invalid', 'invalid utf-8');
                }
            }
        };
    }

    function zigzagEncode(value) {
        return value >= 0 ? value * 2 : -value * 2 - 1;
    }

    function zigzagDecode(value) {
        return value % 2 === 0 ? value / 2 : -(value + 1) / 2;
    }

    function writeEnum(writer, value, values) {
        var index = values.indexOf(value);
        if (index >= 0) {
            writer.varint(index + 1);
        } else {
            writer.varint(0);
            writer.string(String(value == null ? '' : value));
        }
    }

    function readEnum(reader, values) {
        var code = reader.varint();
        if (code === 0) return reader.string();
        if (code > values.length) throw shareError('invalid', 'enum value out of range');
        return values[code - 1];
    }

    var SHARE_TAG_IDS = TAG_DEF.map(function (t) { return t.id; });
    var SHARE_WRITTEN_IDS = ['all', 'newly', 'cover'];
    var SHARE_REPEAT_MODES = ['none', 'all', 'one'];

    function writeShareDate(writer, value) {
        var text = String(value || '');
        var match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
        if (match) {
            var year = Number(match[1]);
            var month = Number(match[2]);
            var day = Number(match[3]);
            var ms = Date.UTC(year, month - 1, day);
            var d = new Date(ms);
            if (d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 &&
                d.getUTCDate() === day) {
                writer.varint(1);
                writer.varint(zigzagEncode(ms / 86400000));
                return;
            }
        }
        writer.varint(0);
        writer.string(text);
    }

    function readShareDate(reader) {
        var tag = reader.varint();
        if (tag === 0) return reader.string();
        if (tag !== 1) throw shareError('invalid', 'invalid date tag');
        var days = zigzagDecode(reader.varint());
        var d = new Date(days * 86400000);
        if (isNaN(d.getTime())) throw shareError('invalid', 'invalid date');
        var year = d.getUTCFullYear();
        if (year < 0 || year > 9999) throw shareError('invalid', 'date out of range');
        function pad(v, n) { return String(v).padStart(n, '0'); }
        return pad(year, 4) + '-' + pad(d.getUTCMonth() + 1, 2) + '-' +
            pad(d.getUTCDate(), 2);
    }

    function writeShareChar(writer, value) {
        var text = String(value);
        var match = /^(game|outside)_(0|[1-9]\d*)$/.exec(text);
        if (match && Number.isSafeInteger(Number(match[2]))) {
            writer.varint(Number(match[2]) * 2 + (match[1] === 'outside' ? 1 : 0) + 1);
        } else {
            writer.varint(0);
            writer.string(text);
        }
    }

    function readShareChar(reader) {
        var code = reader.varint();
        if (code === 0) return reader.string();
        var value = code - 1;
        return (value % 2 === 1 ? 'outside_' : 'game_') + Math.floor(value / 2);
    }

    function isCanonicalSongId(text) {
        return /^(0|[1-9]\d*)$/.test(text) && Number.isSafeInteger(Number(text));
    }

    /*
     * Replace occurrences of the song id inside a vocal key with
     * placeholders: 00 00 = literal NUL, 00 01 = exact id string,
     * 00 02 <width> = zero-padded id. Lossless for any vocal key.
     */
    function vocalKeyTemplate(songId, vocalKey) {
        var candidates = [];
        if (songId) {
            candidates.push({ text: songId, code: [0, 1] });
            if (isCanonicalSongId(songId)) {
                for (var width = 2; width <= 8; width++) {
                    var padded = songId.padStart(width, '0');
                    if (padded !== songId) {
                        candidates.push({ text: padded, code: [0, 2, width] });
                    }
                }
            }
            candidates.sort(function (a, b) { return b.text.length - a.text.length; });
        }
        var out = [];
        var encoder = new TextEncoder();
        var i = 0;
        while (i < vocalKey.length) {
            var ch = vocalKey[i];
            if (ch === '\0') {
                out.push(0, 0);
                i++;
                continue;
            }
            var matched = null;
            for (var c = 0; c < candidates.length; c++) {
                if (vocalKey.startsWith(candidates[c].text, i)) {
                    matched = candidates[c];
                    break;
                }
            }
            if (matched) {
                matched.code.forEach(function (b) { out.push(b); });
                i += matched.text.length;
            } else {
                var codePoint = vocalKey.codePointAt(i);
                var charText = String.fromCodePoint(codePoint);
                encoder.encode(charText).forEach(function (b) { out.push(b); });
                i += charText.length;
            }
        }
        return Uint8Array.from(out);
    }

    function vocalKeyFromTemplate(songId, template) {
        var out = [];
        var encoder = new TextEncoder();
        var i = 0;
        while (i < template.length) {
            var b = template[i++];
            if (b !== 0) {
                out.push(b);
                continue;
            }
            if (i >= template.length) throw shareError('invalid', 'bad vocal template');
            var code = template[i++];
            if (code === 0) {
                out.push(0);
            } else if (code === 1) {
                encoder.encode(songId).forEach(function (x) { out.push(x); });
            } else if (code === 2) {
                if (i >= template.length) throw shareError('invalid', 'bad vocal template');
                var width = template[i++];
                if (width < 2 || width > 8 || !isCanonicalSongId(songId)) {
                    throw shareError('invalid', 'bad vocal template');
                }
                encoder.encode(songId.padStart(width, '0'))
                    .forEach(function (x) { out.push(x); });
            } else {
                throw shareError('invalid', 'bad vocal template');
            }
        }
        try {
            return new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(out));
        } catch (e) {
            throw shareError('invalid', 'invalid vocal key');
        }
    }

    function sharePlaylistFields(playlist) {
        var tracks;
        if (Array.isArray(playlist.tracks) && playlist.tracks.length > 0) {
            tracks = playlist.tracks.map(function (t) {
                return {
                    songId: String(t && t.songId != null ? t.songId : ''),
                    vocalKey: String(t && t.vocalKey != null ? t.vocalKey
                        : (t && t.assetbundleName != null ? t.assetbundleName : ''))
                };
            });
        } else {
            // Legacy songIds-only shape: keep the ids; import migrates them
            // to each song's default vocal exactly as before.
            var seen = new Set();
            tracks = [];
            (Array.isArray(playlist.songIds) ? playlist.songIds : []).forEach(function (id) {
                var songId = String(id);
                if (seen.has(songId)) return;
                seen.add(songId);
                tracks.push({ songId: songId, vocalKey: '' });
            });
        }
        return {
            name: String(playlist.name == null ? '' : playlist.name),
            tracks: tracks,
            searchTerm: String(playlist.searchTerm || ''),
            searchOperator: String(playlist.searchOperator || 'and'),
            publishedFrom: String(playlist.publishedFrom || ''),
            publishedTo: String(playlist.publishedTo || ''),
            activeTag: Array.isArray(playlist.activeTag)
                ? playlist.activeTag.map(String) : [],
            activeWritten: String(playlist.activeWritten || 'all'),
            selectedChars: Array.isArray(playlist.selectedChars)
                ? playlist.selectedChars.map(String) : [],
            sortKey: String(playlist.sortKey || 'publishedAt'),
            sortOrder: String(playlist.sortOrder || 'desc'),
            sortDiff: String(playlist.sortDiff || 'easy'),
            shuffle: !!playlist.shuffle,
            repeatMode: String(playlist.repeatMode || 'none')
        };
    }

    function playlistSharePayload(playlist) {
        var fields = sharePlaylistFields(playlist || {});
        return {
            format: 'sekai-music-playlist',
            version: SHARE_VERSION,
            playlist: fields
        };
    }

    var SHARE_SETTING_BITS = [
        ['searchTerm', ''],
        ['searchOperator', 'and'],
        ['publishedFrom', ''],
        ['publishedTo', ''],
        ['activeTag', null],
        ['activeWritten', 'all'],
        ['selectedChars', null],
        ['sortKey', 'publishedAt'],
        ['sortOrder', 'desc'],
        ['sortDiff', 'easy'],
        ['shuffle', false],
        ['repeatMode', 'none']
    ];

    function encodeSharePlain(fields) {
        var writer = createByteWriter();
        writer.byte(SHARE_VERSION);

        var presence = 0;
        SHARE_SETTING_BITS.forEach(function (entry, index) {
            var value = fields[entry[0]];
            var isDefault = entry[1] === null
                ? value.length === 0
                : value === entry[1];
            if (!isDefault) presence |= (1 << index);
        });
        writer.varint(presence);
        writer.string(fields.name);

        if (presence & (1 << 0)) writer.string(fields.searchTerm);
        if (presence & (1 << 1)) writeEnum(writer, fields.searchOperator, SEARCH_OPERATORS);
        if (presence & (1 << 2)) writeShareDate(writer, fields.publishedFrom);
        if (presence & (1 << 3)) writeShareDate(writer, fields.publishedTo);
        if (presence & (1 << 4)) {
            writer.varint(fields.activeTag.length);
            fields.activeTag.forEach(function (tag) { writeEnum(writer, tag, SHARE_TAG_IDS); });
        }
        if (presence & (1 << 5)) writeEnum(writer, fields.activeWritten, SHARE_WRITTEN_IDS);
        if (presence & (1 << 6)) {
            writer.varint(fields.selectedChars.length);
            fields.selectedChars.forEach(function (charKey) { writeShareChar(writer, charKey); });
        }
        if (presence & (1 << 7)) writeEnum(writer, fields.sortKey, SORT_KEYS);
        if (presence & (1 << 8)) writeEnum(writer, fields.sortOrder, ['desc', 'asc']);
        if (presence & (1 << 9)) writeEnum(writer, fields.sortDiff, DIFF_ORDER);
        // Bit 10 (shuffle) carries its value in the presence bit itself.
        if (presence & (1 << 11)) writeEnum(writer, fields.repeatMode, SHARE_REPEAT_MODES);

        var templates = [];
        var templateIndexByKey = new Map();
        var trackTemplateIndexes = fields.tracks.map(function (track) {
            var template = vocalKeyTemplate(track.songId, track.vocalKey);
            var key = Array.from(template).join(',');
            var index = templateIndexByKey.get(key);
            if (index == null) {
                index = templates.length;
                templateIndexByKey.set(key, index);
                templates.push(template);
            }
            return index;
        });
        writer.varint(templates.length);
        templates.forEach(function (template) {
            writer.varint(template.length);
            writer.bytes(template);
        });

        writer.varint(fields.tracks.length);
        var lastNumericId = 0;
        fields.tracks.forEach(function (track, index) {
            if (isCanonicalSongId(track.songId)) {
                var id = Number(track.songId);
                var delta = id - lastNumericId;
                if (Number.isSafeInteger(delta) && Number.isSafeInteger(zigzagEncode(delta))) {
                    writer.varint(zigzagEncode(delta) + 1);
                    lastNumericId = id;
                } else {
                    writer.varint(0);
                    writer.string(track.songId);
                }
            } else {
                writer.varint(0);
                writer.string(track.songId);
            }
            writer.varint(trackTemplateIndexes[index]);
        });
        return writer.finish();
    }

    function decodeSharePlain(bytes) {
        var reader = createByteReader(bytes);
        var version = reader.byte();
        if (version !== SHARE_VERSION) {
            throw shareError('unsupported-version', 'unsupported share version: ' + version);
        }
        var presence = reader.varint();
        if (presence & ~0xFFF) throw shareError('invalid', 'unknown setting bits');

        var fields = {
            name: reader.string(),
            tracks: [],
            searchTerm: '',
            searchOperator: 'and',
            publishedFrom: '',
            publishedTo: '',
            activeTag: [],
            activeWritten: 'all',
            selectedChars: [],
            sortKey: 'publishedAt',
            sortOrder: 'desc',
            sortDiff: 'easy',
            shuffle: false,
            repeatMode: 'none'
        };
        if (presence & (1 << 0)) fields.searchTerm = reader.string();
        if (presence & (1 << 1)) fields.searchOperator = readEnum(reader, SEARCH_OPERATORS);
        if (presence & (1 << 2)) fields.publishedFrom = readShareDate(reader);
        if (presence & (1 << 3)) fields.publishedTo = readShareDate(reader);
        if (presence & (1 << 4)) {
            var tagCount = reader.varint();
            if (tagCount > reader.remaining) throw shareError('invalid', 'tag count too large');
            for (var i = 0; i < tagCount; i++) {
                fields.activeTag.push(readEnum(reader, SHARE_TAG_IDS));
            }
        }
        if (presence & (1 << 5)) fields.activeWritten = readEnum(reader, SHARE_WRITTEN_IDS);
        if (presence & (1 << 6)) {
            var charCount = reader.varint();
            if (charCount > reader.remaining) throw shareError('invalid', 'char count too large');
            for (var j = 0; j < charCount; j++) {
                fields.selectedChars.push(readShareChar(reader));
            }
        }
        if (presence & (1 << 7)) fields.sortKey = readEnum(reader, SORT_KEYS);
        if (presence & (1 << 8)) fields.sortOrder = readEnum(reader, ['desc', 'asc']);
        if (presence & (1 << 9)) fields.sortDiff = readEnum(reader, DIFF_ORDER);
        fields.shuffle = !!(presence & (1 << 10));
        if (presence & (1 << 11)) fields.repeatMode = readEnum(reader, SHARE_REPEAT_MODES);

        var templateCount = reader.varint();
        if (templateCount > reader.remaining + 1) {
            throw shareError('invalid', 'template count too large');
        }
        var templates = [];
        for (var t = 0; t < templateCount; t++) {
            var templateLength = reader.varint();
            if (templateLength > SHARE_MAX_STRING_BYTES) {
                throw shareError('invalid', 'template too long');
            }
            templates.push(reader.bytes(templateLength));
        }

        var trackCount = reader.varint();
        if (trackCount > SHARE_MAX_TRACKS || trackCount > reader.remaining) {
            throw shareError('invalid', 'track count too large');
        }
        var lastNumericId = 0;
        for (var k = 0; k < trackCount; k++) {
            var code = reader.varint();
            var songId;
            if (code === 0) {
                songId = reader.string();
            } else {
                var id = lastNumericId + zigzagDecode(code - 1);
                if (!Number.isSafeInteger(id) || id < 0) {
                    throw shareError('invalid', 'song id out of range');
                }
                lastNumericId = id;
                songId = String(id);
            }
            var templateIndex = reader.varint();
            if (templateIndex >= templates.length) {
                throw shareError('invalid', 'vocal template index out of range');
            }
            fields.tracks.push({
                songId: songId,
                vocalKey: vocalKeyFromTemplate(songId, templates[templateIndex])
            });
        }
        if (reader.remaining !== 0) {
            throw shareError('invalid', 'trailing bytes in share payload');
        }
        return fields;
    }

    async function transformShareBytes(bytes, StreamCtor, maxOutputBytes) {
        var stream = new StreamCtor('deflate-raw');
        var writer = stream.writable.getWriter();
        var reader = stream.readable.getReader();
        var chunks = [];
        var total = 0;
        var readPromise = (async function () {
            for (;;) {
                var result = await reader.read();
                if (result.done) break;
                total += result.value.length;
                if (maxOutputBytes != null && total > maxOutputBytes) {
                    throw shareError('invalid', 'share payload too large');
                }
                chunks.push(result.value);
            }
        })();
        // The read loop can reject (oversize) while the writer is still
        // being awaited; without an early handler that surfaces as an
        // unhandled rejection even though the error is handled below.
        readPromise.catch(function () {});
        try {
            await writer.write(bytes);
            await writer.close();
        } catch (e) {
            try { await reader.cancel(); } catch (ignored) { /* ignore */ }
            throw e;
        }
        await readPromise;
        var out = new Uint8Array(total);
        var offset = 0;
        chunks.forEach(function (chunk) {
            out.set(chunk, offset);
            offset += chunk.length;
        });
        return out;
    }

    function shareStreamCtor(options, key, globalName) {
        if (options && key in options) return options[key];
        return typeof global[globalName] === 'function' ? global[globalName] : null;
    }

    async function encodePlaylistForSharing(playlist, options) {
        if (!playlist || playlist.default) return '';
        var plain = encodeSharePlain(sharePlaylistFields(playlist));
        var stored = plain;
        var compressed = false;
        var CompressionCtor = shareStreamCtor(options, 'compressionStream', 'CompressionStream');
        if (CompressionCtor) {
            try {
                var deflated = await transformShareBytes(plain, CompressionCtor, null);
                if (deflated.length < plain.length) {
                    stored = deflated;
                    compressed = true;
                }
            } catch (e) {
                // Compression is an optimisation; the raw variant is valid.
                stored = plain;
                compressed = false;
            }
        }
        var headerWriter = createByteWriter();
        headerWriter.byte(compressed ? 1 : 0);
        headerWriter.varint(stored.length);
        var header = headerWriter.finish();
        var crcInput = new Uint8Array(header.length + stored.length);
        crcInput.set(header, 0);
        crcInput.set(stored, header.length);
        var crc = crc32(crcInput);
        var frame = new Uint8Array(header.length + 4 + stored.length);
        frame.set(header, 0);
        frame[header.length] = (crc >>> 24) & 0xFF;
        frame[header.length + 1] = (crc >>> 16) & 0xFF;
        frame[header.length + 2] = (crc >>> 8) & 0xFF;
        frame[header.length + 3] = crc & 0xFF;
        frame.set(stored, header.length + 4);
        return SHARE_PREFIX + bytesToBase64Url(frame);
    }

    /*
     * Throws ShareCodeError with code one of:
     *   'format'               not a share code / old format / bad characters
     *   'unsupported-version'  recognised prefix, unknown version
     *   'unsupported-environment' compressed code but no DecompressionStream
     *   'truncated'            code ends before the declared length
     *   'corrupt'              checksum mismatch / extra data / non-canonical
     *   'invalid'              structurally decoded but values are invalid
     * Old v1/v2 codes are intentionally not accepted.
     */
    async function decodePlaylistShareCode(code, options) {
        var text = normalizeBase64Input(code);
        if (!text) throw shareError('format', 'empty share code');
        if (/^SMP\d/.test(text) && !text.startsWith(SHARE_PREFIX)) {
            throw shareError('unsupported-version', 'unsupported share version');
        }
        if (!text.startsWith(SHARE_PREFIX)) {
            throw shareError('format', 'not a current share code');
        }
        var encoded = text.slice(SHARE_PREFIX.length);
        if (!encoded) throw shareError('truncated', 'share code is truncated');
        if (!/^[A-Za-z0-9_-]+$/.test(encoded)) {
            throw shareError('format', 'invalid characters in share code');
        }
        if (encoded.length % 4 === 1) {
            // A complete code never has this length. If the decodable part
            // already satisfies the declared length, a character was added
            // (corrupt); otherwise the code was cut off (truncated).
            var partialFrame = base64UrlToBytes(encoded.slice(0, -1));
            if (partialFrame.length >= 6) {
                var partialReader = createByteReader(partialFrame.subarray(1));
                try {
                    var partialStoredLength = partialReader.varint();
                    if (partialFrame.length >= 1 + partialReader.pos + 4 + partialStoredLength) {
                        throw shareError('corrupt', 'extra data in share code');
                    }
                } catch (e) {
                    if (e && e.code === 'corrupt') throw e;
                }
            }
            throw shareError('truncated', 'share code is truncated');
        }
        var frame = base64UrlToBytes(encoded);
        if (frame.length < 6) throw shareError('truncated', 'share code is truncated');

        var flags = frame[0];
        if (flags & ~1) throw shareError('format', 'unknown share flags');
        var headerReader = createByteReader(frame.subarray(1));
        var storedLength;
        try {
            storedLength = headerReader.varint();
        } catch (e) {
            if (e && e.code === 'invalid') throw shareError('corrupt', e.message);
            throw e;
        }
        var headerLength = 1 + headerReader.pos;
        if (storedLength > SHARE_MAX_STORED_BYTES) {
            throw shareError('invalid', 'share payload too large');
        }
        var expectedLength = headerLength + 4 + storedLength;
        if (frame.length < expectedLength) {
            throw shareError('truncated', 'share code is truncated');
        }
        if (frame.length > expectedLength) {
            throw shareError('corrupt', 'extra data in share code');
        }
        // Length is exact; a non-canonical final character means the code
        // was altered rather than truncated.
        if (bytesToBase64Url(frame) !== encoded) {
            throw shareError('corrupt', 'non-canonical share code');
        }
        var stored = frame.subarray(headerLength + 4);
        var expectedCrc = ((frame[headerLength] << 24) |
            (frame[headerLength + 1] << 16) |
            (frame[headerLength + 2] << 8) |
            frame[headerLength + 3]) >>> 0;
        var crcInput = new Uint8Array(headerLength + stored.length);
        crcInput.set(frame.subarray(0, headerLength), 0);
        crcInput.set(stored, headerLength);
        if (crc32(crcInput) !== expectedCrc) {
            throw shareError('corrupt', 'share code checksum mismatch');
        }

        var plain;
        if (flags & 1) {
            var DecompressionCtor = shareStreamCtor(
                options, 'decompressionStream', 'DecompressionStream');
            if (!DecompressionCtor) {
                throw shareError('unsupported-environment',
                    'decompression is not available in this browser');
            }
            try {
                plain = await transformShareBytes(
                    stored, DecompressionCtor, SHARE_MAX_PLAIN_BYTES);
            } catch (e) {
                if (e && e.code) throw e;
                throw shareError('invalid', 'share payload cannot be decompressed');
            }
        } else {
            plain = stored;
        }
        if (plain.length > SHARE_MAX_PLAIN_BYTES) {
            throw shareError('invalid', 'share payload too large');
        }
        var fields = decodeSharePlain(plain);
        fields.songIds = Array.from(new Set(fields.tracks.map(function (t) {
            return t.songId;
        })));
        return {
            format: 'sekai-music-playlist',
            version: SHARE_VERSION,
            playlist: fields
        };
    }

    /* ----------------------------------------------------------- speech */

    var DEFAULT_SPEECH_SETTINGS = {
        enabled: true,
        rate: 1.0,
        title: true,
        musicId: true,
        unitTag: true,
        credits: true,
        publishedAt: true,
        vocalCharacters: true,
        order: ['title', 'musicId', 'unitTag', 'credits', 'publishedAt', 'vocalCharacters'],
        timing: 'start'
    };

    var SPEECH_ITEM_LABELS = {
        title: 'タイトル',
        musicId: '楽曲ID',
        unitTag: 'ユニットタグ',
        credits: '作詞・作曲・編曲',
        publishedAt: '公開日時',
        vocalCharacters: '現在再生中の歌唱キャラクター'
    };

    var SPEECH_TOGGLE_KEYS = ['title', 'musicId', 'unitTag', 'credits', 'publishedAt', 'vocalCharacters'];

    function normalizeSpeechSettings(parsed) {
        if (!parsed || typeof parsed !== 'object') {
            return Object.assign({}, DEFAULT_SPEECH_SETTINGS, {
                order: DEFAULT_SPEECH_SETTINGS.order.slice()
            });
        }
        var validKeys = Object.keys(SPEECH_ITEM_LABELS);
        var savedOrder = Array.isArray(parsed.order)
            ? parsed.order.filter(function (k, i, arr) {
                return validKeys.indexOf(k) >= 0 && arr.indexOf(k) === i;
            })
            : [];
        var order = savedOrder.concat(DEFAULT_SPEECH_SETTINGS.order.filter(function (k) {
            return savedOrder.indexOf(k) < 0;
        }));
        var settings = Object.assign({}, DEFAULT_SPEECH_SETTINGS, {
            enabled: parsed.enabled !== false,
            rate: typeof parsed.rate === 'number' && isFinite(parsed.rate)
                ? Math.max(0.75, Math.min(1.25, parsed.rate)) : 1.0,
            order: order,
            timing: parsed.timing === 'end' ? 'end' : 'start'
        });
        SPEECH_TOGGLE_KEYS.forEach(function (key) {
            settings[key] = parsed[key] !== false;
        });
        return settings;
    }

    function adjustSpeechText(text) {
        if (!text) return '未設定';
        return String(text)
            .replace(/[A-Z]{2,}/g, function (m) {
                return m.charAt(0) + m.slice(1).toLowerCase();
            })
            .replace(/[*_~・]/g, ' ')
            .replace(/\b0+(\d+)\b/g, '$1');
    }

    function speechSentence(label, value) {
        return label + '、' + value + '。';
    }

    // context: { settings, tagName, characterNames }
    function buildSpeechParts(music, vocal, context) {
        if (!music) return [];
        var settings = context.settings;
        var partMap = {
            title: function () {
                return settings.title
                    ? speechSentence('タイトル', adjustSpeechText(music.pronunciation || music.title || '未設定'))
                    : null;
            },
            musicId: function () {
                return settings.musicId
                    ? speechSentence('楽曲ID', music.id == null ? '未設定' : music.id)
                    : null;
            },
            unitTag: function () {
                return settings.unitTag ? speechSentence('ユニットタグ', context.tagName) : null;
            },
            credits: function () {
                if (!settings.credits) return null;
                return '作詞、' + adjustSpeechText(music.lyricist) +
                    '。作曲、' + adjustSpeechText(music.composer) +
                    '。編曲、' + adjustSpeechText(music.arranger) + '。';
            },
            publishedAt: function () {
                return settings.publishedAt
                    ? speechSentence('公開日時', formatSpeechDate(music.publishedAt))
                    : null;
            },
            vocalCharacters: function () {
                if (!settings.vocalCharacters) return null;
                var names = context.characterNames || [];
                return speechSentence(
                    '現在再生中の歌唱キャラクター',
                    names.length ? names.join('、') : '未設定'
                );
            }
        };
        return settings.order
            .map(function (key) { return partMap[key] ? partMap[key]() : null; })
            .filter(Boolean);
    }

    function estimateSpeechDuration(text, rateValue) {
        var rate = Math.max(0.75, Math.min(1.25, rateValue || 1));
        var normalized = String(text || '').replace(/\s+/g, ' ').trim();
        var chars = Array.from(normalized);
        if (chars.length === 0) return 0;

        var time = 0;
        var punctuationCount = 0;
        chars.forEach(function (ch) {
            if (/[。、，．,.!?！？:：;；]/.test(ch)) {
                time += 0.18;
                punctuationCount++;
            } else if (/[A-Za-z0-9]/.test(ch)) {
                time += 0.085;
            } else {
                time += 0.16;
            }
        });

        var startup = 1.5;
        var punctuationPause = Math.min(2.5, punctuationCount * 0.08);
        return Math.max(3.0, (time / rate) + startup + punctuationPause);
    }

    var api = {
        TAG_DEF: TAG_DEF,
        WRITTEN_DEF: WRITTEN_DEF,
        DIFF_ORDER: DIFF_ORDER,
        SEARCH_OPERATORS: SEARCH_OPERATORS,
        DEFAULT_PLAYLIST_ID: DEFAULT_PLAYLIST_ID,
        DEFAULT_SPEECH_SETTINGS: DEFAULT_SPEECH_SETTINGS,
        SPEECH_ITEM_LABELS: SPEECH_ITEM_LABELS,
        SPEECH_TOGGLE_KEYS: SPEECH_TOGGLE_KEYS,
        escapeHTML: escapeHTML,
        normalizeSearchText: normalizeSearchText,
        formatDate: formatDate,
        formatTime: formatTime,
        formatSpeechDate: formatSpeechDate,
        jacketUrl: jacketUrl,
        characterImageUrl: characterImageUrl,
        audioUrl: audioUrl,
        uniJacketUrl: uniJacketUrl,
        uniCharacterImageUrl: uniCharacterImageUrl,
        uniAudioUrl: uniAudioUrl,
        nextImageFallbackUrl: nextImageFallbackUrl,
        safeVideoUrl: safeVideoUrl,
        normalizeDefaultVocalPref: normalizeDefaultVocalPref,
        defaultVocal: defaultVocal,
        vocalCharacterNames: vocalCharacterNames,
        vocalCharacterEntries: vocalCharacterEntries,
        createFilterState: createFilterState,
        copyFilterState: copyFilterState,
        cloneFilterState: cloneFilterState,
        resetFilterState: resetFilterState,
        filterStateFromPlaylist: filterStateFromPlaylist,
        applyFilterStateToPlaylist: applyFilterStateToPlaylist,
        filterCacheKey: filterCacheKey,
        createLruCache: createLruCache,
        indexMusics: indexMusics,
        tagLabel: tagLabel,
        filterAndSortMusics: filterAndSortMusics,
        makeTrackKey: makeTrackKey,
        parseTrackKey: parseTrackKey,
        createPlaylist: createPlaylist,
        normalizeTracks: normalizeTracks,
        normalizePlaylist: normalizePlaylist,
        utf8ToBase64: utf8ToBase64,
        base64ToUtf8: base64ToUtf8,
        normalizeBase64Input: normalizeBase64Input,
        playlistSharePayload: playlistSharePayload,
        encodePlaylistForSharing: encodePlaylistForSharing,
        decodePlaylistShareCode: decodePlaylistShareCode,
        SHARE_PREFIX: SHARE_PREFIX,
        SHARE_VERSION: SHARE_VERSION,
        normalizeSpeechSettings: normalizeSpeechSettings,
        adjustSpeechText: adjustSpeechText,
        buildSpeechParts: buildSpeechParts,
        estimateSpeechDuration: estimateSpeechDuration
    };

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    }
    global.AppCore = api;
})(typeof window !== 'undefined' ? window : globalThis);
