import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const Lyrics = require('../js/lyrics.js');

/* Synthetic fixtures only: no real lyrics are reproduced in tests. */

function lrcPayload() {
    return {
        musicId: 10,
        duration: 60,
        vocalId: 100,
        assetbundle: null,
        format: 'lrc',
        lrc: [
            '[ti:合成曲]',
            '[re:test fixture]',
            '[00:05.000]あいうえお',
            '[00:10.000]かきくけこ',
            '[00:15.000]',
            '[00:20.000][00:40.000]さしすせそ'
        ].join('\n'),
        translationLrc: [
            '[00:05.000]訳あ',
            '[00:20.000]訳さ'
        ].join('\n'),
        wordLines: [
            {
                cueStart: 5, start: 5, end: 8, text: 'あいうえお',
                words: [
                    { from: 0, to: 1, start: 5, end: 5.5 },
                    { from: 1, to: 2, start: 5.5, end: 6 },
                    { from: 2, to: 5, start: 6, end: 8 }
                ]
            }
        ],
        rubyLines: [
            { cueStart: 10, text: 'かきくけこ', ruby: [{ from: 0, to: 2, reading: 'かき' }] }
        ],
        romajiLines: [
            { cueStart: 5, text: 'あいうえお', romaji: 'aiueo', source: 'generated' }
        ],
        lineTimings: [],
        credits: { translation: '訳者' },
        sources: [['https://example.test/wiki/Song?oldid=1', 'CC BY-SA 4.0',
            'https://creativecommons.org/licenses/by-sa/4.0/']]
    };
}

function bilingualPayload() {
    return {
        musicId: 20,
        duration: 90,
        vocalId: 200,
        assetbundle: '0020_01',
        format: 'bilingual_json',
        performers: [
            { performerId: '歌唱者-01', name: '歌手A', characterId: 1, color: '#ff0000' },
            { performerId: '歌唱者-02', name: '歌手B', characterId: 2 }
        ],
        lines: [
            {
                start: 4, end: 8, text: 'たちつてと', translation: '訳た',
                segments: [
                    { text: 'たち', performerIds: ['歌唱者-01'] },
                    { text: 'つてと', performerIds: ['歌唱者-01', '歌唱者-02'] }
                ],
                performerIds: [],
                words: [
                    { from: 0, to: 2, start: 4, end: 5 },
                    { from: 2, to: 5, start: 5, end: 8 }
                ],
                ruby: [{ from: 0, to: 1, reading: 'た' }],
                romaji: 'tachitsuteto', romajiSource: 'sekaipedia'
            },
            {
                start: 10, end: 14, text: 'なにぬねの', translation: '訳な',
                segments: [{ text: 'なにぬねの', performerIds: ['歌唱者-02'] }],
                performerIds: []
            }
        ],
        versions: [
            {
                vocalId: 201, assetbundle: '0020_02', duration: 91,
                performers: [
                    { performerId: '歌唱者-03', name: '歌手C', characterId: 3 }
                ],
                source: 'A',
                singers: [
                    { row: 0, segments: [{ text: 'たちつてと', performerIds: ['歌唱者-03'] }] },
                    {
                        row: 1, text: 'はひふへほ', translation: '訳は', romaji: 'hahifuheho',
                        performerIds: ['歌唱者-03']
                    }
                ]
            }
        ],
        sources: [['https://example.test/wiki/Song2?oldid=2', 'CC BY-SA 4.0', null]]
    };
}

test('lyrics: lrc format normalises rows, timing, ruby and attachments', () => {
    const model = Lyrics.normalizeLyrics(lrcPayload(), { vocalId: 100 });
    assert.equal(model.musicId, 10);
    assert.equal(model.format, 'lrc');
    assert.equal(model.singersKnown, true);
    assert.deepEqual(model.performers, []);
    // The empty [00:15] cue ends the previous row; the repeated tag makes
    // two rows of the last line.
    assert.deepEqual(model.lines.map(l => [l.start, l.end, l.text]), [
        [5, 8, 'あいうえお'],       // word timing shortens the end
        [10, 15, 'かきくけこ'],
        [20, 40, 'さしすせそ'],
        [40, 60, 'さしすせそ']
    ]);
    assert.equal(model.lines[0].words.length, 3);
    assert.equal(model.lines[0].translation, '訳あ');
    assert.equal(model.lines[0].romaji, 'aiueo');
    assert.deepEqual(model.lines[1].ruby, [{ from: 0, to: 2, reading: 'かき' }]);
    assert.equal(model.lines[1].translation, undefined); // never carried over
    assert.equal(model.lines[2].translation, '訳さ');
    assert.equal(model.sources[0][1], 'CC BY-SA 4.0');
});

test('lyrics: bilingual format keeps performers, segments and words', () => {
    const model = Lyrics.normalizeLyrics(bilingualPayload(), { vocalId: 200 });
    assert.equal(model.singersKnown, true);
    assert.deepEqual(model.performers.map(p => p.name), ['歌手A', '歌手B']);
    assert.equal(model.performers[0].color, '#ff0000');
    assert.equal(model.lines[0].segments.length, 2);
    assert.deepEqual(model.lines[0].segments[1].performerIds, ['歌唱者-01', '歌唱者-02']);
    assert.equal(model.lines[0].words.length, 2);
    assert.deepEqual(model.lines[0].ruby, [{ from: 0, to: 1, reading: 'た' }]);
});

test('lyrics: versions diff replaces singers and differing words', () => {
    const model = Lyrics.normalizeLyrics(bilingualPayload(), { vocalId: 201 });
    assert.equal(model.singersKnown, true);
    assert.equal(model.duration, 91);
    assert.deepEqual(model.performers.map(p => p.name), ['歌手C']);
    assert.deepEqual(model.lines[0].segments,
        [{ text: 'たちつてと', performerIds: ['歌唱者-03'] }]);
    // Different words: reference ruby/words are dropped, diff text is used,
    // and the shared timeline is kept.
    assert.equal(model.lines[1].text, 'はひふへほ');
    assert.equal(model.lines[1].start, 10);
    assert.equal(model.lines[1].ruby, undefined);
    assert.equal(model.lines[1].words, undefined);
    assert.deepEqual(model.lines[1].performerIds, ['歌唱者-03']);
});

test('lyrics: unrecorded vocal keeps text and timeline without singers', () => {
    const model = Lyrics.normalizeLyrics(bilingualPayload(), { vocalId: 999 });
    assert.equal(model.singersKnown, false);
    assert.deepEqual(model.performers, []);
    assert.equal(model.lines[0].text, 'たちつてと');
    assert.equal(model.lines[0].segments, undefined);
    assert.equal(model.lines[0].words.length, 2);
});

test('lyrics: vocal resolution prefers vocalId, falls back to assetbundle', () => {
    const payload = bilingualPayload();
    assert.equal(Lyrics.findVersion(payload, { vocalId: 200 }), 'default');
    assert.equal(Lyrics.findVersion(payload, { vocalId: 201 }).vocalId, 201);
    assert.equal(Lyrics.findVersion(payload, { assetbundle: '0020_01' }), 'default');
    assert.equal(Lyrics.findVersion(payload, { assetbundle: '0020_02' }).vocalId, 201);
    assert.equal(Lyrics.findVersion(payload, {}), null);
    assert.equal(Lyrics.findVersion(payload, { vocalId: 999, assetbundle: '0020_01' }), null);
    // A reference rendition recorded only by bundle matches by bundle even
    // when the caller knows a vocalId.
    const bundleOnly = { ...payload, vocalId: null };
    assert.equal(Lyrics.findVersion(bundleOnly, { vocalId: 555, assetbundle: '0020_01' }),
        'default');
});

test('lyrics: invalid words, ruby and segments are dropped, line survives', () => {
    const payload = bilingualPayload();
    payload.lines[0].words = [{ from: 0, to: 99, start: 4, end: 5 }];
    payload.lines[0].ruby = [
        { from: 0, to: 2, reading: 'たち' },
        { from: 1, to: 3, reading: 'ちつ' } // overlaps the first
    ];
    payload.lines[0].segments = [{ text: 'たち', performerIds: ['歌唱者-01'] }];
    const model = Lyrics.normalizeLyrics(payload, { vocalId: 200 });
    assert.equal(model.lines[0].words, undefined);
    assert.deepEqual(model.lines[0].ruby, [{ from: 0, to: 2, reading: 'たち' }]);
    assert.equal(model.lines[0].segments, undefined);
});

test('lyrics: simultaneous untimed rows merge into one display line', () => {
    const payload = bilingualPayload();
    payload.lines = [
        {
            start: 4, end: 8, text: 'たち', segments: [{ text: 'たち', performerIds: ['歌唱者-01'] }]
        },
        {
            start: 4, end: 8, text: 'つてと',
            segments: [{ text: 'つてと', performerIds: ['歌唱者-02'] }],
            ruby: [{ from: 0, to: 1, reading: 'つ' }]
        }
    ];
    delete payload.versions;
    const model = Lyrics.normalizeLyrics(payload, { vocalId: 200 });
    assert.equal(model.lines.length, 1);
    assert.equal(model.lines[0].text, 'たち\nつてと');
    assert.equal(model.lines[0].segments.map(s => s.text).join(''), 'たち\nつてと');
    assert.deepEqual(model.lines[0].ruby, [{ from: 3, to: 4, reading: 'つ' }]);
});

test('lyrics: LRC parser handles metadata, repeats and out-of-range cues', () => {
    const rows = Lyrics.parseLrcRows(
        '[ti:x]\n[00:01.50]あ\n[99:00.00]範囲外\n[00:03.000][00:04.000]い\n[00:05.000]',
        60);
    assert.deepEqual(rows.map(r => [r.cueStart, r.end, r.text]), [
        [1.5, 3, 'あ'],
        [3, 4, 'い'],
        [4, 5, 'い']
    ]);
});

test('lyrics: activeLineIndex tracks the current line', () => {
    const lines = [
        { start: 5, end: 8, text: 'a' },
        { start: 10, end: 12, text: 'b' }
    ];
    assert.equal(Lyrics.activeLineIndex(lines, 0), -1);
    assert.equal(Lyrics.activeLineIndex(lines, 5), 0);
    assert.equal(Lyrics.activeLineIndex(lines, 9), 0); // gap keeps previous
    assert.equal(Lyrics.activeLineIndex(lines, 10), 1);
    assert.equal(Lyrics.activeLineIndex([], 10), -1);
});

/* ------------------------------------------------------------- client */

function fakeFetch(routes, calls) {
    return async (url) => {
        calls.push(url);
        const route = routes[url];
        if (!route) return { ok: false, status: 404, json: async () => null };
        if (route instanceof Error) throw route;
        return { ok: true, status: 200, json: async () => route };
    };
}

const INDEX_URL = 'https://jp-master.unipjsk.com/lyrics/version.json';

test('lyrics client: index lookup, payload fetch and caching', async () => {
    const calls = [];
    const payload = lrcPayload();
    const client = Lyrics.createLyricsClient({
        fetchImpl: fakeFetch({
            [INDEX_URL]: { v: 1, songs: { 10: '0123456789abcdef' } },
            'https://jp-master.unipjsk.com/lyrics/10.0123456789abcdef.json': payload
        }, calls)
    });
    const [a, b] = await Promise.all([client.loadSongLyrics(10), client.loadSongLyrics(10)]);
    assert.equal(a, payload);
    assert.equal(b, payload);
    assert.equal(calls.length, 2); // one index + one payload, shared
    await client.loadSongLyrics(10);
    assert.equal(calls.length, 2); // cached within TTL
    assert.equal(await client.loadSongLyrics(11), null); // not in index
    assert.equal(calls.length, 2);
});

test('lyrics client: index revalidates after TTL and keeps last good on failure', async () => {
    const calls = [];
    let now = 1000;
    let indexFails = false;
    const client = Lyrics.createLyricsClient({
        now: () => now,
        indexTtlMs: 60000,
        fetchImpl: async (url) => {
            calls.push(url);
            if (url === INDEX_URL) {
                if (indexFails) throw new Error('offline');
                return {
                    ok: true, status: 200,
                    json: async () => ({ v: 1, songs: { 10: '0123456789abcdef', 11: 'fedcba9876543210' } })
                };
            }
            const id = Number(url.split('/').pop().split('.')[0]);
            return {
                ok: true, status: 200,
                json: async () => ({ ...lrcPayload(), musicId: id })
            };
        }
    });
    await client.loadSongLyrics(10);
    now += 61000;
    indexFails = true;
    // Revalidation fails, but the previous index still resolves song 11.
    const payload = await client.loadSongLyrics(11);
    assert.equal(payload.musicId, 11);
    assert.equal(calls.filter(u => u === INDEX_URL).length, 2);
});

test('lyrics client: first index failure rejects and can be retried', async () => {
    let attempts = 0;
    const client = Lyrics.createLyricsClient({
        fetchImpl: async (url) => {
            attempts++;
            if (attempts === 1) throw new Error('offline');
            if (url === INDEX_URL) {
                return { ok: true, status: 200, json: async () => ({ v: 1, songs: {} }) };
            }
            return { ok: false, status: 404, json: async () => null };
        }
    });
    await assert.rejects(client.loadSongLyrics(10));
    assert.equal(await client.loadSongLyrics(10), null);
});

test('lyrics client: invalid hash and mismatched payload reject', async () => {
    const badHash = Lyrics.createLyricsClient({
        fetchImpl: fakeFetch({ [INDEX_URL]: { v: 1, songs: { 10: 'not-a-hash' } } }, [])
    });
    await assert.rejects(badHash.loadSongLyrics(10), /invalid version hash/);

    const mismatch = Lyrics.createLyricsClient({
        fetchImpl: fakeFetch({
            [INDEX_URL]: { v: 1, songs: { 10: '0123456789abcdef' } },
            'https://jp-master.unipjsk.com/lyrics/10.0123456789abcdef.json':
                { ...lrcPayload(), musicId: 99 }
        }, [])
    });
    await assert.rejects(mismatch.loadSongLyrics(10), /invalid payload/);
    await assert.rejects(mismatch.loadSongLyrics(0), /invalid musicId/);
});

/* ------------------------------------------------------- fetch chain */

const PAYLOAD_URL = 'https://jp-master.unipjsk.com/lyrics/10.0123456789abcdef.json';
const viaAllOrigins = (url) => 'https://api.allorigins.win/raw?url=' + encodeURIComponent(url);
const viaCorsLol = (url) => 'https://api.cors.lol/?url=' + encodeURIComponent(url);
const viaCorsDev = (url) => 'https://proxy.cors.dev/' + url;
const okJson = (data) => ({ ok: true, status: 200, json: async () => data });
const INDEX = { v: 1, songs: { 10: '0123456789abcdef', 11: 'fedcba9876543210' } };

test('lyrics client: direct failure falls back to a proxy and sticks to it', async () => {
    const calls = [];
    const client = Lyrics.createLyricsClient({
        fetchImpl: async (url, init) => {
            calls.push(url);
            assert.equal(init.credentials, 'omit');
            if (!url.includes('allorigins')) throw new TypeError('CORS blocked');
            if (url === viaAllOrigins(INDEX_URL)) return okJson(INDEX);
            const id = Number(decodeURIComponent(url).split('/').pop().split('.')[0]);
            return okJson({ ...lrcPayload(), musicId: id });
        }
    });
    assert.equal((await client.loadSongLyrics(10)).musicId, 10);
    // Direct index attempt, then the proxy for both index and payload:
    // the successful route is preferred, so no second direct attempt.
    assert.deepEqual(calls, [INDEX_URL, viaCorsDev(INDEX_URL), viaAllOrigins(INDEX_URL), viaAllOrigins(PAYLOAD_URL)]);
    await client.loadSongLyrics(11);
    assert.equal(calls[4],
        viaAllOrigins('https://jp-master.unipjsk.com/lyrics/11.fedcba9876543210.json'));
    assert.equal(calls.length, 5);
});

test('lyrics client: non-JSON and wrong-shape proxy replies fall through', async () => {
    const calls = [];
    const client = Lyrics.createLyricsClient({
        fetchImpl: async (url) => {
            calls.push(url);
            if (url === INDEX_URL) throw new TypeError('CORS blocked');
            if (url === viaCorsDev(INDEX_URL)) {
                // Proxy answered with an HTML error page.
                return {
                    ok: true, status: 200,
                    json: async () => { throw new SyntaxError('not json'); }
                };
            }
            if (url === viaAllOrigins(INDEX_URL)) return okJson(INDEX);
            if (url === viaAllOrigins(PAYLOAD_URL)) {
                return okJson({ ...lrcPayload(), musicId: 99 }); // wrong song
            }
            if (url === viaCorsDev(PAYLOAD_URL)) return okJson(lrcPayload());
            throw new Error('unexpected url ' + url);
        }
    });
    assert.equal((await client.loadSongLyrics(10)).musicId, 10);
    assert.deepEqual(calls, [
        INDEX_URL,
        viaCorsDev(INDEX_URL),
        viaAllOrigins(INDEX_URL),
        viaAllOrigins(PAYLOAD_URL), // preferred route, but wrong shape
        PAYLOAD_URL,                // remaining routes in order
        viaCorsDev(PAYLOAD_URL)
    ]);
});

test('lyrics client: preferred route failure moves on and re-preferences', async () => {
    const calls = [];
    let allOriginsDown = false;
    const client = Lyrics.createLyricsClient({
        fetchImpl: async (url) => {
            calls.push(url);
            if (url.includes('allorigins')) {
                if (allOriginsDown) throw new TypeError('proxy down');
                if (url === viaAllOrigins(INDEX_URL)) return okJson(INDEX);
                return okJson({ ...lrcPayload(), musicId: 10 });
            }
            if (url.includes('cors.lol')) {
                return okJson({ ...lrcPayload(), musicId: 11 });
            }
            throw new TypeError('CORS blocked'); // direct
        }
    });
    await client.loadSongLyrics(10);
    allOriginsDown = true;
    assert.equal((await client.loadSongLyrics(11)).musicId, 11);
    // Preferred proxy tried first, then direct, then the next proxy wins.
    assert.deepEqual(calls.slice(4), [
        viaAllOrigins('https://jp-master.unipjsk.com/lyrics/11.fedcba9876543210.json'),
        'https://jp-master.unipjsk.com/lyrics/11.fedcba9876543210.json',
        viaCorsDev('https://jp-master.unipjsk.com/lyrics/11.fedcba9876543210.json'),
        viaCorsLol('https://jp-master.unipjsk.com/lyrics/11.fedcba9876543210.json')
    ]);
});

test('lyrics client: all routes failing rejects after trying each once', async () => {
    const calls = [];
    const client = Lyrics.createLyricsClient({
        fetchImpl: async (url) => {
            calls.push(url);
            throw new TypeError('blocked');
        }
    });
    await assert.rejects(client.loadSongLyrics(10), /blocked/);
    assert.deepEqual(calls, [
        INDEX_URL,
        viaCorsDev(INDEX_URL),
        viaAllOrigins(INDEX_URL),
        viaCorsLol(INDEX_URL)
    ]);
});

test('lyrics client: injected proxy list replaces the defaults', async () => {
    const calls = [];
    const client = Lyrics.createLyricsClient({
        proxies: ['https://proxy.example.test/?u={url}'],
        fetchImpl: async (url) => {
            calls.push(url);
            if (url === INDEX_URL) throw new TypeError('CORS blocked');
            if (url.endsWith(encodeURIComponent(INDEX_URL))) return okJson(INDEX);
            return okJson(lrcPayload());
        }
    });
    assert.equal((await client.loadSongLyrics(10)).musicId, 10);
    assert.equal(calls[1], 'https://proxy.example.test/?u=' + encodeURIComponent(INDEX_URL));
    assert.equal(calls.length, 3);
});
