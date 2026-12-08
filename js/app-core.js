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
        function pad(n) { return String(n).padStart(2, '0'); }
        return d.getFullYear() + '/' + pad(d.getMonth() + 1) + '/' + pad(d.getDate()) +
            ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
    }

    function formatTime(sec) {
        if (isNaN(sec) || !isFinite(sec)) return '0:00';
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
        target.activeTag = new Set(source.activeTag || []);
        target.activeWritten = ['all', 'newly', 'cover'].indexOf(source.activeWritten) >= 0
            ? source.activeWritten : 'all';
        target.selectedChars = new Set(source.selectedChars || []);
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
        var charsSelected = state.selectedChars instanceof Set ? state.selectedChars : new Set();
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

    function playlistSharePayload(playlist) {
        return {
            format: 'sekai-music-playlist',
            version: 2,
            playlist: {
                name: playlist.name,
                songIds: Array.from(new Set((playlist.songIds || []).map(String))),
                tracks: Array.isArray(playlist.tracks)
                    ? playlist.tracks.map(function (t) {
                        return { songId: String(t.songId), vocalKey: String(t.vocalKey) };
                    })
                    : [],
                searchTerm: playlist.searchTerm || '',
                searchOperator: playlist.searchOperator || 'and',
                publishedFrom: playlist.publishedFrom || '',
                publishedTo: playlist.publishedTo || '',
                activeTag: Array.isArray(playlist.activeTag) ? playlist.activeTag.map(String) : [],
                activeWritten: playlist.activeWritten || 'all',
                selectedChars: Array.isArray(playlist.selectedChars)
                    ? playlist.selectedChars.map(String) : [],
                sortKey: playlist.sortKey || 'publishedAt',
                sortOrder: playlist.sortOrder || 'desc',
                sortDiff: playlist.sortDiff || 'easy',
                shuffle: !!playlist.shuffle,
                repeatMode: playlist.repeatMode || 'none'
            }
        };
    }

    function encodePlaylistForSharing(playlist) {
        if (!playlist || playlist.default) return '';
        return utf8ToBase64(JSON.stringify(playlistSharePayload(playlist)));
    }

    // Throws on malformed input or an unsupported format/version.
    // Import accepts share versions 1 and 2.
    function decodePlaylistShareCode(code) {
        var payload = JSON.parse(base64ToUtf8(normalizeBase64Input(code)));
        var supported = payload && payload.format === 'sekai-music-playlist' &&
            (payload.version === 1 || payload.version === 2);
        if (!supported || !payload.playlist || typeof payload.playlist !== 'object') {
            throw new Error('unsupported format');
        }
        return payload;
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
            ? parsed.order.filter(function (k) { return validKeys.indexOf(k) >= 0; })
            : [];
        var order = savedOrder.concat(DEFAULT_SPEECH_SETTINGS.order.filter(function (k) {
            return savedOrder.indexOf(k) < 0;
        }));
        var settings = Object.assign({}, DEFAULT_SPEECH_SETTINGS, {
            enabled: parsed.enabled !== false,
            rate: typeof parsed.rate === 'number'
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
