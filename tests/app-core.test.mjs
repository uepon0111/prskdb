import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const core = require('../js/app-core.js');

/* ------------------------------------------------------------ fixtures */

const gameChars = new Map([
    [1, { id: 1, firstName: '星乃', givenName: '一歌' }],
    [2, { id: 2, firstName: '天馬', givenName: '咲希' }],
    [3, { id: 3, firstName: '初音', givenName: 'ミク' }]
]);
const outsideChars = new Map([[9, { id: 9, name: '巡音ルカ' }]]);

function vocal(assetbundleName, type, chars) {
    return {
        assetbundleName,
        musicVocalType: type,
        characters: chars.map(([characterType, characterId]) => ({ characterType, characterId }))
    };
}

const musics = [
    {
        id: 1, title: 'Tell Your World', pronunciation: 'てるゆあわーるど',
        lyricist: 'kz', composer: 'kz', arranger: 'kz',
        publishedAt: Date.UTC(2020, 0, 15), isNewlyWrittenMusic: false
    },
    {
        id: 2, title: 'アイドル新鋭隊', pronunciation: 'あいどるしんえいたい',
        lyricist: 'marasy', composer: 'marasy', arranger: 'marasy',
        publishedAt: Date.UTC(2021, 5, 1), isNewlyWrittenMusic: true
    },
    {
        id: 3, title: 'needLe', pronunciation: 'にーどる',
        lyricist: 'DECO*27', composer: 'DECO*27', arranger: 'Rockwell',
        publishedAt: Date.UTC(2022, 11, 31), isNewlyWrittenMusic: true
    }
];
const vocalMap = new Map([
    [1, [vocal('v1_sekai', 'sekai', [['game_character', 1], ['game_character', 3]]),
         vocal('v1_vs', 'virtual_singer', [['game_character', 3], ['outside_character', 9]])]],
    [2, [vocal('v2_sekai', 'sekai', [['game_character', 2]])]],
    [3, [vocal('v3_sekai', 'sekai', [['game_character', 1]]),
         vocal('v3_other', 'sekai', [['game_character', 2]])]]
]);
const tagMap = new Map([[1, ['vocaloid']], [2, ['idol']], [3, ['light_music_club']]]);
const diffMap = new Map([
    [1, { easy: { playLevel: 5 }, master: { playLevel: 26 } }],
    [2, { easy: { playLevel: 7 }, master: { playLevel: 30 } }],
    [3, { easy: { playLevel: 6 } }]
]);

function vocalDisplayName(v) {
    return core.vocalCharacterNames(v, gameChars, outsideChars).join(', ') || 'Unknown Vocal';
}

const indexed = core.indexMusics(musics, {
    vocalMap, tagMap, diffMap, vocalDisplayName
});

function filter(overrides) {
    return core.filterAndSortMusics(musics, core.createFilterState(overrides))
        .map(m => m.id);
}

function playlistContext(overrides = {}) {
    return {
        dataComplete: true,
        musics,
        musicById: indexed.musicById,
        musicIdSet: indexed.musicIdSet,
        hasVocal: (musicId, vocalKey) =>
            (vocalMap.get(Number(musicId)) || []).some(v => v.assetbundleName === vocalKey),
        defaultTrack: (music) => {
            const v = core.defaultVocal(vocalMap.get(music.id) || [], 'sekai');
            return v ? { songId: String(music.id), vocalKey: v.assetbundleName } : null;
        },
        now: () => 1700000000000,
        ...overrides
    };
}

/* --------------------------------------------------------------- text */

test('escapeHTML and search normalization preserve current semantics', () => {
    assert.equal(core.escapeHTML('<a href="x">&\'</a>'),
        '&lt;a href=&quot;x&quot;&gt;&amp;&#39;&lt;/a&gt;');
    assert.equal(core.escapeHTML(null), '');
    // NFKC, lower-case, hiragana -> katakana
    assert.equal(core.normalizeSearchText('ＴＥＬＬ　てる'), 'tell テル');
    assert.equal(core.normalizeSearchText(null), '');
});

test('format helpers', () => {
    assert.equal(core.formatTime(65), '1:05');
    assert.equal(core.formatTime(NaN), '0:00');
    assert.equal(core.formatTime(Infinity), '0:00');
    assert.equal(core.formatDate(0), '-');
    assert.equal(core.formatSpeechDate(0), '未設定');
    const d = new Date(2024, 0, 2, 3, 4);
    assert.equal(core.formatDate(d.getTime()), '2024/01/02 03:04');
    assert.equal(core.formatSpeechDate(d.getTime()), '2024年1月2日 3時4分');
});

test('URL builders and safe video URL', () => {
    assert.equal(core.jacketUrl('https://a', 7, 'ph'),
        'https://a/music/jacket/jacket_s_007/jacket_s_007.webp');
    assert.equal(core.jacketUrl('https://a', 'x', 'ph'), 'ph');
    assert.equal(core.jacketUrl('https://a', 0, 'ph'), 'ph');
    assert.equal(core.characterImageUrl('https://a', '1/2'),
        'https://a/character/character_sd_l/chr_sp_1%2F2.webp');
    assert.equal(core.audioUrl('https://a', { assetbundleName: ' a b ' }),
        'https://a/music/long/a%20b/a%20b.mp3');
    assert.equal(core.audioUrl('https://a', { assetbundleName: '' }), '');
    assert.equal(core.audioUrl('https://a', null), '');
    assert.equal(core.safeVideoUrl('https://www.youtube.com/watch?v=x').hostname,
        'www.youtube.com');
    assert.equal(core.safeVideoUrl('http://www.youtube.com/watch?v=x'), null);
    assert.equal(core.safeVideoUrl('https://evil.example/watch'), null);
    assert.equal(core.safeVideoUrl('javascript:alert(1)'), null);
});

/* ------------------------------------------------------------- vocals */

test('default vocal preference and character names', () => {
    assert.equal(core.normalizeDefaultVocalPref('virtual_singer'), 'virtual_singer');
    assert.equal(core.normalizeDefaultVocalPref('bogus'), 'sekai');
    assert.equal(core.defaultVocal(vocalMap.get(1), 'virtual_singer').assetbundleName, 'v1_vs');
    assert.equal(core.defaultVocal(vocalMap.get(2), 'virtual_singer').assetbundleName, 'v2_sekai');
    assert.equal(core.defaultVocal([], 'sekai'), null);
    assert.deepEqual(
        core.vocalCharacterNames(vocalMap.get(1)[0], gameChars, outsideChars),
        ['星乃一歌', '初音ミク']);
    assert.deepEqual(
        core.vocalCharacterNames(vocal('x', 'sekai', [['game_character', 99]]), gameChars, outsideChars),
        []);
    assert.deepEqual(
        core.vocalCharacterEntries(vocal('x', 'sekai', [['game_character', 99], ['outside_character', 9]]),
            gameChars, outsideChars),
        [
            { isGame: true, characterId: 99, name: 'Unknown' },
            { isGame: false, characterId: 9, name: '巡音ルカ' }
        ]);
});

/* ---------------------------------------------------- filter and sort */

test('indexMusics builds search text, tag label and character key sets', () => {
    assert.equal(indexed.musicById.get('1').title, 'Tell Your World');
    assert.ok(indexed.musicIdSet.has('2'));
    assert.ok(musics[0]._searchText.includes('テルユアワールド'));
    assert.ok(musics[0]._searchText.includes('星乃一歌'));
    assert.equal(musics[1]._tagLabel, 'モモジャン');
    assert.equal(core.tagLabel(musics[2], tagMap), 'レオニ');
    assert.equal(musics[0]._vocalCharacterKeySets.length, 2);
});

test('search operators AND/OR/NAND/NOR with normalization', () => {
    assert.deepEqual(filter({ searchTerm: 'tell world' }), [1]);
    assert.deepEqual(filter({ searchTerm: 'てるゆあ' }), [1]);
    assert.deepEqual(filter({ searchTerm: 'tell needle' }), []);
    assert.deepEqual(filter({ searchTerm: 'tell needle', searchOperator: 'or' }), [3, 1]);
    assert.deepEqual(filter({ searchTerm: 'tell needle', searchOperator: 'nand' }), [3, 2, 1]);
    assert.deepEqual(filter({ searchTerm: 'tell needle', searchOperator: 'nor' }), [2]);
    assert.deepEqual(filter({ searchTerm: 'kz' }), [1]);
    assert.deepEqual(filter({ searchTerm: '1' }), [1]);
});

test('tag, written, date range and character filters', () => {
    assert.deepEqual(filter({ activeTag: new Set(['idol']) }), [2]);
    assert.deepEqual(filter({ activeTag: new Set(['all']) }), [3, 2, 1]);
    assert.deepEqual(filter({ activeTag: new Set(['idol', 'vocaloid']) }), [2, 1]);
    assert.deepEqual(filter({ activeWritten: 'newly' }), [3, 2]);
    assert.deepEqual(filter({ activeWritten: 'cover' }), [1]);
    assert.deepEqual(filter({ publishedFrom: '2021-01-01', publishedTo: '2021-12-31' }), [2]);
    assert.deepEqual(filter({ publishedFrom: '2022-12-31', publishedTo: '2022-12-31' }), [3]);
    // Character AND must hold within one vocal version: song 3 has 一歌 and
    // 咲希 in different versions, so it must not match both together.
    assert.deepEqual(filter({ selectedChars: new Set(['game_1', 'game_3']) }), [1]);
    assert.deepEqual(filter({ selectedChars: new Set(['game_1', 'game_2']) }), []);
    assert.deepEqual(filter({ selectedChars: new Set(['outside_9']) }), [1]);
});

test('sorting by id, title, publishedAt and level', () => {
    assert.deepEqual(filter({ sortKey: 'id', sortOrder: 'asc' }), [1, 2, 3]);
    assert.deepEqual(filter({ sortKey: 'id', sortOrder: 'desc' }), [3, 2, 1]);
    assert.deepEqual(filter({ sortKey: 'publishedAt', sortOrder: 'desc' }), [3, 2, 1]);
    assert.deepEqual(filter({ sortKey: 'publishedAt', sortOrder: 'asc' }), [1, 2, 3]);
    assert.deepEqual(filter({ sortKey: 'title', sortOrder: 'asc' }), [2, 1, 3]);
    // Level sort drops songs without that difficulty.
    assert.deepEqual(filter({ sortKey: 'level', sortDiff: 'master', sortOrder: 'desc' }), [2, 1]);
    assert.deepEqual(filter({ sortKey: 'level', sortDiff: 'easy', sortOrder: 'asc' }), [1, 3, 2]);
});

test('filter state clone/reset/playlist round-trip and LRU cache', () => {
    const state = core.createFilterState({
        searchTerm: 'x', activeTag: new Set(['idol']), sortOrder: 'asc'
    });
    const clone = core.cloneFilterState(state);
    clone.activeTag.add('street');
    assert.equal(state.activeTag.has('street'), false);

    const playlist = {};
    core.applyFilterStateToPlaylist(state, playlist);
    assert.deepEqual(playlist.activeTag, ['idol']);
    const restored = core.filterStateFromPlaylist(playlist);
    assert.equal(restored.searchTerm, 'x');
    assert.equal(restored.sortOrder, 'asc');

    core.resetFilterState(state);
    assert.equal(state.searchTerm, '');
    assert.equal(state.sortKey, 'publishedAt');
    assert.equal(state.activeTag.size, 0);

    const cache = core.createLruCache(2);
    cache.set('a', 1); cache.set('b', 2);
    assert.equal(cache.get('a'), 1);
    cache.set('c', 3);
    assert.equal(cache.get('b'), null);
    assert.equal(cache.get('c'), 3);

    const filterCache = core.createLruCache(4);
    const first = core.filterAndSortMusics(musics, core.createFilterState(), filterCache);
    const second = core.filterAndSortMusics(musics, core.createFilterState(), filterCache);
    assert.equal(first, second);
});

/* ---------------------------------------------------------- playlists */

test('track keys round-trip and reject garbage', () => {
    const key = core.makeTrackKey(1, { assetbundleName: 'v1_sekai' });
    assert.deepEqual(core.parseTrackKey(key), { songId: '1', vocalKey: 'v1_sekai' });
    assert.equal(core.parseTrackKey('not json'), null);
    assert.equal(core.parseTrackKey('["1"]'), null);
});

test('normalizeTracks: dedupe, unknown dropped when complete, kept when incomplete', () => {
    const ctx = playlistContext();
    assert.deepEqual(core.normalizeTracks([
        { songId: 1, vocalKey: 'v1_sekai' },
        { songId: '1', vocalKey: 'v1_sekai' },
        { songId: 99, vocalKey: 'nope' },
        { songId: 2, vocalKey: 'missing' },
        null,
        { songId: 2, assetbundleName: 'v2_sekai' }
    ], [], ctx), [
        { songId: '1', vocalKey: 'v1_sekai' },
        { songId: '2', vocalKey: 'v2_sekai' }
    ]);

    const incomplete = playlistContext({ dataComplete: false });
    assert.deepEqual(core.normalizeTracks([
        { songId: 99, vocalKey: 'nope' }
    ], [], incomplete), [{ songId: '99', vocalKey: 'nope' }]);
});

test('normalizeTracks: legacy songIds migrate to default vocal', () => {
    const ctx = playlistContext();
    assert.deepEqual(core.normalizeTracks([], [1, 2, 99], ctx), [
        { songId: '1', vocalKey: 'v1_sekai' },
        { songId: '2', vocalKey: 'v2_sekai' }
    ]);
    // Existing tracks win over legacy songIds.
    assert.deepEqual(core.normalizeTracks(
        [{ songId: 1, vocalKey: 'v1_vs' }], [2], ctx),
        [{ songId: '1', vocalKey: 'v1_vs' }]);
});

test('normalizePlaylist: defaults, validation and incomplete-data preservation', () => {
    const ctx = playlistContext();
    const normalized = core.normalizePlaylist({
        id: 'p1', name: '  テスト  ',
        tracks: [{ songId: 1, vocalKey: 'v1_vs' }],
        songIds: [1, 99],
        searchOperator: 'bogus', sortKey: 'bogus', sortOrder: 'sideways',
        sortDiff: 'bogus', activeWritten: 'bogus', repeatMode: 'bogus'
    }, 0, ctx);
    assert.equal(normalized.name, 'テスト');
    assert.deepEqual(normalized.songIds, ['1']);
    assert.equal(normalized.searchOperator, 'and');
    assert.equal(normalized.sortKey, 'publishedAt');
    assert.equal(normalized.sortOrder, 'desc');
    assert.equal(normalized.sortDiff, 'easy');
    assert.equal(normalized.activeWritten, 'all');
    assert.equal(normalized.repeatMode, 'none');

    const incomplete = playlistContext({ dataComplete: false });
    const kept = core.normalizePlaylist({
        id: 'p2', name: '保持',
        tracks: [{ songId: 99, vocalKey: 'nope' }],
        songIds: [99, 100]
    }, 0, incomplete);
    assert.deepEqual(kept.tracks, [{ songId: '99', vocalKey: 'nope' }]);
    assert.deepEqual(kept.songIds, ['99', '100']);

    const def = core.normalizePlaylist({ id: 'default-all', name: '何か' }, 0, ctx);
    assert.equal(def.default, true);
    assert.deepEqual(def.songIds, ['1', '2', '3']);

    assert.equal(core.normalizePlaylist(null, 0, ctx), null);
    assert.equal(core.normalizePlaylist({ name: '' }, 3, ctx).id, 'playlist-1700000000000-3');
});

test('createPlaylist defaults match stored shape', () => {
    const playlist = core.createPlaylist({ id: 'x', name: '名前' });
    assert.deepEqual(Object.keys(playlist), [
        'id', 'name', 'default', 'songIds', 'tracks', 'searchTerm', 'searchOperator',
        'publishedFrom', 'publishedTo', 'activeTag', 'activeWritten', 'selectedChars',
        'sortKey', 'sortOrder', 'sortDiff', 'shuffle', 'repeatMode'
    ]);
    assert.equal(playlist.sortKey, 'publishedAt');
    assert.equal(playlist.repeatMode, 'none');
});

/* -------------------------------------------------------------- share */

test('share encode/decode round-trip with Japanese text (v2)', () => {
    const playlist = {
        ...core.createPlaylist({ id: 'p1', name: 'お気に入り♪' }),
        songIds: ['1', '2'],
        tracks: [
            { songId: '1', vocalKey: 'v1_vs' },
            { songId: '2', vocalKey: 'v2_sekai' }
        ],
        searchTerm: 'てる',
        activeTag: ['idol'],
        selectedChars: ['game_1']
    };
    const code = core.encodePlaylistForSharing(playlist);
    const payload = core.decodePlaylistShareCode(code);
    assert.equal(payload.format, 'sekai-music-playlist');
    assert.equal(payload.version, 2);
    assert.equal(payload.playlist.name, 'お気に入り♪');
    assert.deepEqual(payload.playlist.tracks, playlist.tracks);
    assert.equal(payload.playlist.id, undefined);
    // Whitespace in pasted codes is ignored.
    assert.equal(core.decodePlaylistShareCode(' ' + code.slice(0, 8) + '\n' + code.slice(8))
        .playlist.name, 'お気に入り♪');
    assert.equal(core.encodePlaylistForSharing({ ...playlist, default: true }), '');
});

test('share decode accepts v1 and rejects unsupported payloads', () => {
    const v1 = core.utf8ToBase64(JSON.stringify({
        format: 'sekai-music-playlist',
        version: 1,
        playlist: { name: '旧形式', songIds: ['1', '2'] }
    }));
    const payload = core.decodePlaylistShareCode(v1);
    assert.equal(payload.version, 1);
    assert.deepEqual(payload.playlist.songIds, ['1', '2']);

    assert.throws(() => core.decodePlaylistShareCode(core.utf8ToBase64(JSON.stringify({
        format: 'sekai-music-playlist', version: 3, playlist: {}
    }))));
    assert.throws(() => core.decodePlaylistShareCode(core.utf8ToBase64('{"x":1}')));
    assert.throws(() => core.decodePlaylistShareCode('!!!not-base64!!!'));
});

/* ------------------------------------------------------------- speech */

test('speech settings normalization preserves defaults and order repair', () => {
    assert.deepEqual(core.normalizeSpeechSettings(null), {
        ...core.DEFAULT_SPEECH_SETTINGS,
        order: [...core.DEFAULT_SPEECH_SETTINGS.order]
    });
    const normalized = core.normalizeSpeechSettings({
        enabled: false, rate: 9, title: false,
        order: ['credits', 'bogus', 'title'], timing: 'end'
    });
    assert.equal(normalized.enabled, false);
    assert.equal(normalized.rate, 1.25);
    assert.equal(normalized.title, false);
    assert.equal(normalized.musicId, true);
    assert.deepEqual(normalized.order,
        ['credits', 'title', 'musicId', 'unitTag', 'publishedAt', 'vocalCharacters']);
    assert.equal(normalized.timing, 'end');
    assert.equal(core.normalizeSpeechSettings({ timing: 'bogus' }).timing, 'start');
});

test('speech parts: content, item order and text adjustment', () => {
    const settings = core.normalizeSpeechSettings(null);
    const parts = core.buildSpeechParts(musics[0], vocalMap.get(1)[0], {
        settings,
        tagName: 'バチャシン',
        characterNames: ['星乃一歌', '初音ミク']
    });
    assert.equal(parts[0], 'タイトル、てるゆあわーるど。');
    assert.equal(parts[1], '楽曲ID、1。');
    assert.equal(parts[2], 'ユニットタグ、バチャシン。');
    assert.equal(parts[3], '作詞、kz。作曲、kz。編曲、kz。');
    assert.match(parts[4], /^公開日時、2020年1月15日 /);
    assert.equal(parts[5], '現在再生中の歌唱キャラクター、星乃一歌、初音ミク。');

    const reordered = core.normalizeSpeechSettings({
        order: ['vocalCharacters', 'title'],
        musicId: false, unitTag: false, credits: false, publishedAt: false
    });
    assert.deepEqual(core.buildSpeechParts(musics[2], vocalMap.get(3)[0], {
        settings: reordered, tagName: 'レオニ', characterNames: ['星乃一歌']
    }), [
        '現在再生中の歌唱キャラクター、星乃一歌。',
        'タイトル、にーどる。'
    ]);

    assert.equal(core.adjustSpeechText('DECO*27'), 'Deco 27');
    assert.equal(core.adjustSpeechText(''), '未設定');
    assert.deepEqual(core.buildSpeechParts(null, null, { settings }), []);
});

test('speech duration estimate is stable and rate-aware', () => {
    assert.equal(core.estimateSpeechDuration('', 1), 0);
    const slow = core.estimateSpeechDuration('タイトル、てるゆあわーるど。', 0.75);
    const fast = core.estimateSpeechDuration('タイトル、てるゆあわーるど。', 1.25);
    assert.ok(slow > fast);
    assert.ok(fast >= 3.0);
    // Out-of-range rates clamp to the setting range.
    assert.equal(core.estimateSpeechDuration('あ', 99),
        core.estimateSpeechDuration('あ', 1.25));
});
