import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const Rec = require('../js/recommendations.js');

function seededRandom(seed) {
    let state = seed >>> 0;
    return () => {
        state = (state * 1664525 + 1013904223) >>> 0;
        return state / 0x100000000;
    };
}

function candidate(id, unit, characters, publishedAt = 0, creators = []) {
    return { id, unit, characters, publishedAt, creators };
}

test('listen threshold is 30s, or half for shorter tracks', () => {
    assert.equal(Rec.listenThresholdSeconds(180), 30);
    assert.equal(Rec.listenThresholdSeconds(40), 20);
    assert.equal(Rec.listenThresholdSeconds(0), 30);
    assert.equal(Rec.listenThresholdSeconds(NaN), 30);
});

test('tracker counts once after actually hearing the threshold', () => {
    const tracker = Rec.createListenTracker();
    tracker.start({ musicId: 1, unit: 'idol', characters: ['game_1'] });
    let event = null;
    for (let pos = 0; pos <= 31; pos += 1) {
        event = tracker.observe({ position: pos, duration: 180, playing: true }) || event;
    }
    assert.deepEqual(event, { musicId: '1', unit: 'idol', characters: ['game_1'], creators: [] });
    // No second count for the same activation.
    assert.equal(tracker.observe({ position: 60, duration: 180, playing: true }), null);
});

test('tracker ignores seeks and pauses when accumulating', () => {
    const tracker = Rec.createListenTracker();
    tracker.start({ musicId: 2, unit: 'street', characters: [] });
    tracker.observe({ position: 0, duration: 180, playing: true });
    // Seek jump must not count as listened time.
    tracker.observe({ position: 120, duration: 180, playing: true, seek: true });
    for (let pos = 121; pos <= 140; pos += 1) {
        assert.equal(tracker.observe({ position: pos, duration: 180, playing: true }), null);
    }
    // Paused samples do not accumulate either.
    tracker.observe({ position: 140, duration: 180, playing: false });
    let event = null;
    for (let pos = 141; pos <= 152; pos += 1) {
        event = tracker.observe({ position: pos, duration: 180, playing: true }) || event;
    }
    assert.equal(event.musicId, '2');
});

test('recordListen aggregates song, unit and characters', () => {
    let stats = Rec.emptyStats();
    stats = Rec.recordListen(stats,
        { musicId: 10, unit: 'idol', characters: ['game_1', 'game_1', 'game_2'] }, 1000);
    stats = Rec.recordListen(stats,
        { musicId: 11, unit: 'idol', characters: ['game_1'] }, 2000);
    assert.equal(stats.total, 2);
    assert.equal(Rec.playCountOf(stats, 10), 1);
    assert.equal(stats.units.idol, 2);
    assert.equal(stats.chars.game_1, 2);
    assert.equal(stats.chars.game_2, 1);
    assert.deepEqual(stats.recent, ['11', '10']);
});

test('corrupt stored stats fall back to empty stats', () => {
    assert.deepEqual(Rec.parseStats('not json'), Rec.emptyStats());
    assert.deepEqual(Rec.parseStats(''), Rec.emptyStats());
    assert.deepEqual(Rec.parseStats('[1,2]'), Rec.emptyStats());
    const stats = Rec.parseStats(JSON.stringify({
        total: 'x',
        songs: { 1: { c: 3, last: 5 }, 2: { c: -1 }, 3: 'bad' },
        units: { idol: 2, street: 'bad' },
        chars: null,
        recent: ['1', '1', 2, null]
    }));
    assert.equal(stats.total, 3);
    assert.equal(Rec.playCountOf(stats, 1), 3);
    assert.equal(stats.units.idol, 2);
    assert.equal(stats.units.street, undefined);
    assert.deepEqual(stats.recent, ['1', '2']);
    assert.equal(Rec.parseStats(Rec.serializeStats(stats)).total, 3);
});

test('recommendations favour familiar units/chars and fewer plays', () => {
    let stats = Rec.emptyStats();
    for (let i = 0; i < 8; i++) {
        stats = Rec.recordListen(stats,
            { musicId: 100 + i, unit: 'idol', characters: ['game_1'] }, 1000 + i);
    }
    const candidates = [
        candidate(1, 'idol', ['game_1']),      // familiar, unplayed
        candidate(2, 'idol', ['game_1']),      // familiar, played a lot
        candidate(3, 'street', ['game_9']),    // unfamiliar, unplayed
        candidate(4, 'idol', ['game_2']),      // familiar unit, unplayed
        candidate(5, 'theme_park', ['game_8']),
        candidate(6, 'idol', ['game_1'])
    ];
    stats.songs['2'] = { c: 12, last: 1 };
    stats.songs['6'] = { c: 2, last: 1 };
    const picked = Rec.selectRecommendations({
        candidates, stats, count: 3, random: seededRandom(42)
    }).map(c => c.id);
    assert.equal(picked.length, 3);
    assert.ok(picked.includes(1), `expected unplayed familiar track in ${picked}`);
    assert.ok(!picked.includes(2), `heavily played track should not dominate: ${picked}`);
});

test('recommendations are not limited to 0-1 plays', () => {
    let stats = Rec.emptyStats();
    for (let i = 0; i < 6; i++) {
        stats = Rec.recordListen(stats,
            { musicId: 200 + i, unit: 'idol', characters: ['game_1'] }, 1000 + i);
    }
    // Every candidate has been played at least twice; selection must
    // still return tracks (fewest plays first), not an empty list.
    const candidates = [2, 3, 5, 8, 13].map((plays, i) => {
        const c = candidate(i + 1, 'idol', ['game_1']);
        stats.songs[String(c.id)] = { c: plays, last: 1 };
        return c;
    });
    const picked = Rec.selectRecommendations({
        candidates, stats, count: 3, random: seededRandom(7)
    }).map(c => c.id);
    assert.equal(picked.length, 3);
    assert.ok(picked.includes(1), `least-played track should be picked: ${picked}`);
});

test('recently listened and excluded tracks are not recommended', () => {
    let stats = Rec.emptyStats();
    stats = Rec.recordListen(stats,
        { musicId: 1, unit: 'idol', characters: ['game_1'] }, 1000);
    const candidates = [
        candidate(1, 'idol', ['game_1']),
        candidate(2, 'idol', ['game_1']),
        candidate(3, 'idol', ['game_1']),
        candidate(4, 'idol', ['game_1'])
    ];
    const picked = Rec.selectRecommendations({
        candidates, stats, count: 2, excludeIds: [3], random: seededRandom(1)
    }).map(c => c.id);
    assert.equal(picked.length, 2);
    assert.ok(!picked.includes(1) && !picked.includes(3));
});

test('no history falls back to newest plus unit-diverse random', () => {
    const candidates = [
        candidate(1, 'idol', [], 100),
        candidate(2, 'idol', [], 500),
        candidate(3, 'street', [], 400),
        candidate(4, 'theme_park', [], 300),
        candidate(5, 'school_refusal', [], 200),
        candidate(6, 'vocaloid', [], 50)
    ];
    const picked = Rec.selectRecommendations({
        candidates, stats: Rec.emptyStats(), count: 5, random: seededRandom(3)
    });
    assert.equal(picked.length, 5);
    // Newest half (3 of 5) leads the list.
    assert.deepEqual(picked.slice(0, 3).map(c => c.id), [2, 3, 4]);
    const units = new Set(picked.map(c => c.unit));
    assert.ok(units.size >= 4, `expected unit diversity, got ${[...units]}`);
});

test('creator names split joint credits but keep single names intact', () => {
    assert.deepEqual(
        Rec.creatorKeysOf({ lyricist: 'Giga、TeddyLoid', composer: '八王子P / Giga', arranger: 'Giga' }),
        ['giga', 'teddyloid', '八王子p']);
    // ・ and parenthesised aliases are part of one name, "-" is no credit.
    assert.deepEqual(
        Rec.creatorKeysOf({ lyricist: 'ユリイ・カノン', composer: '堀江晶太(kemu)', arranger: '-' }),
        ['ユリイ・カノン', '堀江晶太(kemu)']);
    assert.deepEqual(Rec.creatorKeysOf(['まらしぃ＆じん', ' Rockwell ']),
        ['まらしぃ', 'じん', 'rockwell']);
    assert.deepEqual(Rec.creatorKeysOf(null), []);
});

test('recordListen aggregates creators once per track across roles', () => {
    let stats = Rec.emptyStats();
    stats = Rec.recordListen(stats, {
        musicId: 10, unit: 'idol', characters: [],
        creators: { lyricist: 'DECO*27', composer: 'DECO*27', arranger: 'DECO*27' }
    }, 1000);
    stats = Rec.recordListen(stats, {
        musicId: 11, unit: 'street', characters: [],
        creators: ['DECO*27', '40mP']
    }, 2000);
    assert.equal(stats.creators['deco*27'], 2);
    assert.equal(stats.creators['40mp'], 1);
    // Stats stored before creator aggregation existed still load.
    const legacy = Rec.parseStats(JSON.stringify({
        total: 1, songs: { 1: { c: 1, last: 5 } }, units: { idol: 1 }, chars: {}, recent: ['1']
    }));
    assert.deepEqual(legacy.creators, {});
    assert.equal(legacy.total, 1);
});

test('recommendations favour familiar creators and fewer plays', () => {
    let stats = Rec.emptyStats();
    for (let i = 0; i < 8; i++) {
        stats = Rec.recordListen(stats, {
            musicId: 300 + i, unit: 'other', characters: [],
            creators: { lyricist: 'じん', composer: 'じん', arranger: 'じん' }
        }, 1000 + i);
    }
    const candidates = [
        candidate(1, 'other', [], 0, ['じん']),       // familiar creator, unplayed
        candidate(2, 'other', [], 0, ['じん']),       // familiar creator, played a lot
        candidate(3, 'other', [], 0, ['知らない人']),  // unfamiliar, unplayed
        candidate(4, 'other', [], 0, ['じん', '誰か']),
        candidate(5, 'other', [], 0, []),
        candidate(6, 'other', [], 0, ['別の人'])
    ];
    stats.songs['2'] = { c: 12, last: 1 };
    const picked = Rec.selectRecommendations({
        candidates, stats, count: 3, random: seededRandom(42)
    }).map(c => c.id);
    assert.equal(picked.length, 3);
    assert.ok(picked.includes(1), `expected unplayed familiar-creator track in ${picked}`);
    assert.ok(!picked.includes(2), `heavily played track should not dominate: ${picked}`);
});


test('creator names colliding with Object.prototype still aggregate', () => {
    let stats = Rec.emptyStats();
    stats = Rec.recordListen(stats, {
        musicId: '1', unit: 'idol', characters: [],
        creators: ['constructor', '__proto__']
    }, 1000);
    stats = Rec.recordListen(stats, {
        musicId: '2', unit: 'idol', characters: [],
        creators: ['constructor']
    }, 2000);
    const roundTripped = Rec.parseStats(Rec.serializeStats(stats));
    assert.equal(roundTripped.creators['constructor'], 2);
    assert.equal(roundTripped.creators['__proto__'], 1);
});
