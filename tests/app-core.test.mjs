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

test('Uni fallback URL builders and image fallback chain', () => {
    const primary = 'https://storage.sekai.best/sekai-jp-assets';
    const uni = 'https://assets.unipjsk.com';
    assert.equal(core.uniJacketUrl(uni, 7, 'ph'),
        uni + '/startapp/music/jacket/jacket_s_007/jacket_s_007.webp');
    assert.equal(core.uniJacketUrl(uni, 'x', 'ph'), 'ph');
    assert.equal(core.uniCharacterImageUrl(uni, 21),
        uni + '/startapp/character/character_sd_l/chr_sp_21.png');
    assert.equal(core.uniAudioUrl(uni, { assetbundleName: '0001_01' }),
        uni + '/ondemand/music/long/0001_01/0001_01.mp3');
    assert.equal(core.uniAudioUrl(uni, null), '');

    // Jacket: primary webp -> Uni webp -> Uni png -> primary retry -> null
    let url = primary + '/music/jacket/jacket_s_797/jacket_s_797.webp';
    url = core.nextImageFallbackUrl(url, primary, uni, 123);
    assert.equal(url, uni + '/startapp/music/jacket/jacket_s_797/jacket_s_797.webp');
    url = core.nextImageFallbackUrl(url, primary, uni, 123);
    assert.equal(url, uni + '/startapp/music/jacket/jacket_s_797/jacket_s_797.png');
    url = core.nextImageFallbackUrl(url, primary, uni, 123);
    assert.equal(url, primary + '/music/jacket/jacket_s_797/jacket_s_797.webp?t=123');
    assert.equal(core.nextImageFallbackUrl(url, primary, uni, 124), null);

    // Character: primary webp -> Uni png -> primary retry -> null
    url = primary + '/character/character_sd_l/chr_sp_21.webp';
    url = core.nextImageFallbackUrl(url, primary, uni, 5);
    assert.equal(url, uni + '/startapp/character/character_sd_l/chr_sp_21.png');
    url = core.nextImageFallbackUrl(url, primary, uni, 5);
    assert.equal(url, primary + '/character/character_sd_l/chr_sp_21.webp?t=5');
    assert.equal(core.nextImageFallbackUrl(url, primary, uni, 6), null);

    assert.equal(core.nextImageFallbackUrl('data:image/gif;base64,x', primary, uni, 1), null);
    assert.equal(core.nextImageFallbackUrl('https://example.invalid/x.webp', primary, uni, 1), null);
    assert.equal(core.nextImageFallbackUrl('', primary, uni, 1), null);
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

async function assertShareError(code, promise) {
    await assert.rejects(promise, (error) => {
        assert.equal(error.code, code);
        return true;
    });
}

test('share v3 round-trip preserves name, order, duplicates, vocals and settings', async () => {
    const playlist = {
        ...core.createPlaylist({ id: 'p1', name: 'お気に入り♪' }),
        tracks: [
            { songId: '1', vocalKey: 'vs_0001_01' },
            { songId: '650', vocalKey: 'se_0650_02' },
            { songId: '1', vocalKey: 'vs_0001_01' },
            { songId: 'abc', vocalKey: 'x_abc_000abc\0y' }
        ],
        searchTerm: 'てる',
        searchOperator: 'or',
        publishedFrom: '2020-09-30',
        publishedTo: 'not-a-date',
        activeTag: ['idol', 'unknown-tag'],
        activeWritten: 'newly',
        selectedChars: ['game_1', 'outside_9', 'custom_3'],
        sortKey: 'level',
        sortOrder: 'asc',
        sortDiff: 'master',
        shuffle: true,
        repeatMode: 'all'
    };
    const code = await core.encodePlaylistForSharing(playlist);
    assert.ok(code.startsWith('SMP3'));
    assert.match(code, /^SMP3[A-Za-z0-9_-]+$/);
    const payload = await core.decodePlaylistShareCode(code);
    assert.equal(payload.format, 'sekai-music-playlist');
    assert.equal(payload.version, 3);
    assert.equal(payload.playlist.name, 'お気に入り♪');
    assert.deepEqual(payload.playlist.tracks, playlist.tracks);
    assert.deepEqual(payload.playlist.songIds, ['1', '650', 'abc']);
    assert.equal(payload.playlist.id, undefined);
    for (const key of ['searchTerm', 'searchOperator', 'publishedFrom', 'publishedTo',
        'activeTag', 'activeWritten', 'selectedChars', 'sortKey', 'sortOrder',
        'sortDiff', 'shuffle', 'repeatMode']) {
        assert.deepEqual(payload.playlist[key], playlist[key], key);
    }
    // Whitespace in pasted codes is ignored.
    assert.equal((await core.decodePlaylistShareCode(
        ' ' + code.slice(0, 8) + '\n' + code.slice(8))).playlist.name, 'お気に入り♪');
    assert.equal(await core.encodePlaylistForSharing({ ...playlist, default: true }), '');
});

test('share v3 compresses a 100-track playlist and falls back without CompressionStream', async () => {
    let seed = 42;
    const rnd = () => {
        seed = (seed * 1103515245 + 12345) % 2147483648;
        return seed / 2147483648;
    };
    const tracks = [];
    const seen = new Set();
    while (tracks.length < 100) {
        const id = 1 + Math.floor(rnd() * 650);
        const vocalKey = `${['vs', 'se', 'an'][Math.floor(rnd() * 3)]}_` +
            `${String(id).padStart(4, '0')}_0${1 + Math.floor(rnd() * 3)}`;
        if (seen.has(id + vocalKey)) continue;
        seen.add(id + vocalKey);
        tracks.push({ songId: String(id), vocalKey });
    }
    const playlist = {
        ...core.createPlaylist({ id: 'p', name: 'お気に入り再生リスト' }),
        tracks
    };
    const code = await core.encodePlaylistForSharing(playlist);
    // The old v2 JSON+base64 form was ~6,636 chars for this shape.
    assert.ok(code.length < 600, `expected compact code, got ${code.length}`);
    assert.deepEqual((await core.decodePlaylistShareCode(code)).playlist.tracks, tracks);

    // Raw fallback: no CompressionStream at encode time, and the resulting
    // code decodes even without DecompressionStream.
    const rawCode = await core.encodePlaylistForSharing(playlist, { compressionStream: null });
    assert.deepEqual(
        (await core.decodePlaylistShareCode(rawCode, { decompressionStream: null }))
            .playlist.tracks,
        tracks);
    // A compressed code on a browser without DecompressionStream is a
    // distinct, explainable error.
    await assertShareError('unsupported-environment',
        core.decodePlaylistShareCode(code, { decompressionStream: null }));
});

test('share decode distinguishes truncated, corrupt, format and invalid codes', async () => {
    const playlist = {
        ...core.createPlaylist({ id: 'p', name: 'テスト再生リスト' }),
        tracks: Array.from({ length: 30 }, (_, i) => ({
            songId: String(i + 1),
            vocalKey: `vs_${String(i + 1).padStart(4, '0')}_01`
        }))
    };
    const code = await core.encodePlaylistForSharing(playlist);

    // Truncation at several positions.
    for (const cut of [4, 8, 12, Math.floor(code.length / 2), code.length - 1]) {
        await assertShareError('truncated',
            core.decodePlaylistShareCode(code.slice(0, cut)));
    }
    // One altered character in the middle: checksum mismatch.
    const mid = Math.floor(code.length / 2);
    const altered = code.slice(0, mid) +
        (code[mid] === 'A' ? 'B' : 'A') + code.slice(mid + 1);
    await assertShareError('corrupt', core.decodePlaylistShareCode(altered));
    // Extra trailing character.
    await assertShareError('corrupt', core.decodePlaylistShareCode(code + 'A'));
    // Invalid character / not a share code / old formats.
    await assertShareError('format', core.decodePlaylistShareCode(code.slice(0, 10) + '!'));
    await assertShareError('format', core.decodePlaylistShareCode('hello'));
    await assertShareError('format', core.decodePlaylistShareCode(''));
    const v1 = core.utf8ToBase64(JSON.stringify({
        format: 'sekai-music-playlist', version: 1,
        playlist: { name: '旧形式', songIds: ['1', '2'] }
    }));
    await assertShareError('format', core.decodePlaylistShareCode(v1));
    const v2 = core.utf8ToBase64(JSON.stringify({
        format: 'sekai-music-playlist', version: 2,
        playlist: { name: '旧形式', songIds: ['1'], tracks: [{ songId: '1', vocalKey: 'v1' }] }
    }));
    await assertShareError('format', core.decodePlaylistShareCode(v2));
    await assertShareError('unsupported-version',
        core.decodePlaylistShareCode('SMP4' + code.slice(4)));

    // Structurally valid frame + checksum, but semantically invalid values
    // (track references a vocal template that does not exist).
    const plain = Uint8Array.from([3, 0, 0, 0, 1, 3, 5]);
    const header = Uint8Array.from([0, plain.length]);
    const crcInput = Uint8Array.from([...header, ...plain]);
    let crc = 0xFFFFFFFF;
    for (const byte of crcInput) {
        crc ^= byte;
        for (let k = 0; k < 8; k++) {
            crc = (crc & 1) ? (0xEDB88320 ^ (crc >>> 1)) : (crc >>> 1);
        }
    }
    crc = (crc ^ 0xFFFFFFFF) >>> 0;
    const frame = Uint8Array.from([
        ...header,
        (crc >>> 24) & 0xFF, (crc >>> 16) & 0xFF, (crc >>> 8) & 0xFF, crc & 0xFF,
        ...plain
    ]);
    const invalidCode = 'SMP3' + Buffer.from(frame).toString('base64url');
    await assertShareError('invalid', core.decodePlaylistShareCode(invalidCode));
});

test('share encode keeps legacy songIds-only playlists importable', async () => {
    const code = await core.encodePlaylistForSharing({
        ...core.createPlaylist({ id: 'p', name: '旧データ' }),
        songIds: ['2', '1', '2'],
        tracks: []
    });
    const payload = await core.decodePlaylistShareCode(code);
    assert.deepEqual(payload.playlist.tracks, [
        { songId: '2', vocalKey: '' },
        { songId: '1', vocalKey: '' }
    ]);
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


test('audit boundaries: filter state, formatting and speech settings', () => {
    // selectedChars as a plain array still filters.
    const state = core.createFilterState();
    state.selectedChars = ['game_1'];
    const filtered = core.filterAndSortMusics(musics, state);
    assert.ok(filtered.length < musics.length && filtered.length > 0);
    // Corrupt string values must not explode into per-character sets.
    const corrupt = core.createFilterState({ activeTag: 'vocaloid', selectedChars: 'game_1' });
    assert.equal(corrupt.activeTag.size, 0);
    assert.equal(corrupt.selectedChars.size, 0);
    assert.equal(core.formatTime(-61), '0:00');
    assert.equal(core.formatDate('not-a-date'), '-');
    const speech = core.normalizeSpeechSettings({
        rate: NaN, order: ['title', 'title', 'credits']
    });
    assert.equal(speech.rate, 1.0);
    assert.equal(speech.order.filter(k => k === 'title').length, 1);
});
