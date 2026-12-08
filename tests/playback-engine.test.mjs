import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { PlaybackEngine, buildOrder, nextOrderPosition } = require('../js/playback-engine.js');

class FakeAudio {
    constructor() {
        this.src = '';
        this.preload = '';
        this.playsInline = false;
        this.muted = false;
        this.volume = 1;
        this.paused = true;
        this.ended = false;
        this.duration = 180;
        this.currentTime = 0;
        this.readyState = 0;
        this.playbackRate = 1;
        this.error = null;
        this.playCalls = 0;
        this.loadCalls = 0;
        this.pauseCalls = 0;
        this.listeners = new Map();
        this.playBehavior = () => Promise.resolve();
    }
    addEventListener(name, fn) {
        if (!this.listeners.has(name)) this.listeners.set(name, new Set());
        this.listeners.get(name).add(fn);
    }
    removeEventListener(name, fn) {
        this.listeners.get(name)?.delete(fn);
    }
    emit(name) {
        for (const fn of [...(this.listeners.get(name) || [])]) fn({ type: name });
    }
    play() {
        this.playCalls++;
        this.paused = false;
        this.ended = false;
        return this.playBehavior();
    }
    pause() {
        this.pauseCalls++;
        this.paused = true;
    }
    load() {
        this.loadCalls++;
        this.readyState = 0;
        this.currentTime = 0;
        this.paused = true;
    }
    removeAttribute(name) {
        if (name === 'src') this.src = '';
    }
}

function entries(count) {
    return Array.from({ length: count }, (_, i) => ({
        key: `track-${i}`,
        url: `https://example.invalid/${i}.mp3`,
        title: `Title ${i}`,
        artist: `Artist ${i}`,
        album: 'Sekai Music DB',
        artworkUrl: `https://example.invalid/${i}.webp`,
        musicId: i + 1,
        vocalKey: `vocal-${i}`,
        playlistId: 'list-1',
    }));
}

function makeEngine(overrides = {}) {
    const audio = new FakeAudio();
    const preloaders = [];
    const events = [];
    const notices = [];
    let now = 1_000_000;
    const engine = new PlaybackEngine({
        audio,
        createPreloader: () => {
            const p = new FakeAudio();
            preloaders.push(p);
            return p;
        },
        now: () => now,
        setInterval: () => 1,
        clearInterval: () => {},
        rng: () => 0,
        onEvent: (type, detail) => events.push({ type, detail }),
        onNotice: (code, detail) => notices.push({ code, detail }),
        ...overrides,
    });
    return {
        engine,
        audio,
        preloaders,
        events,
        notices,
        advanceNow(ms) { now += ms; },
        get now() { return now; },
    };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

test('buildOrder: shuffle keeps current first and contains every index once', () => {
    const order = buildOrder(6, 2, true, () => 0.42);
    assert.equal(order[0], 2);
    assert.deepEqual([...order].sort((a, b) => a - b), [0, 1, 2, 3, 4, 5]);
    assert.deepEqual(buildOrder(4, 1, false), [0, 1, 2, 3]);
    assert.deepEqual(buildOrder(0, 0, true), []);
});

test('nextOrderPosition: repeat modes', () => {
    assert.equal(nextOrderPosition(0, 3, 'none', true), 1);
    assert.equal(nextOrderPosition(2, 3, 'none', true), -1);
    assert.equal(nextOrderPosition(2, 3, 'all', true), 0);
    assert.equal(nextOrderPosition(1, 3, 'one', true), 1);
    assert.equal(nextOrderPosition(1, 3, 'one', false), 2);
});

test('ended advances synchronously: src swap and play() before any await', () => {
    const { engine, audio, events } = makeEngine();
    engine.setQueue(entries(3), 0, { sourcePlaylistId: 'list-1', autoplay: true, userInitiated: true });
    assert.equal(audio.src, 'https://example.invalid/0.mp3');
    assert.equal(audio.playCalls, 1);

    audio.ended = true;
    audio.paused = true;
    audio.emit('ended');
    // No await: the transition must already have happened.
    assert.equal(audio.src, 'https://example.invalid/1.mp3');
    assert.equal(audio.playCalls, 2);
    assert.equal(engine.currentEntry.key, 'track-1');
    assert.equal(engine.state.intent, 'playing');

    const trackEvents = events.filter((e) => e.type === 'track');
    assert.equal(trackEvents.length, 2);
    assert.equal(trackEvents[1].detail.reason, 'auto-next');
});

test('track event fires after play() is invoked', () => {
    const order = [];
    const audio = new FakeAudio();
    const originalPlay = audio.play.bind(audio);
    audio.play = () => { order.push('play'); return originalPlay(); };
    const engine = new PlaybackEngine({
        audio,
        setInterval: () => 1,
        clearInterval: () => {},
        onEvent: (type) => { if (type === 'track') order.push('track'); },
    });
    engine.setQueue(entries(2), 0, { autoplay: true, userInitiated: true });
    assert.deepEqual(order, ['play', 'track']);
});

test('toggle during loading pauses and late loadedmetadata does not revive playback', async () => {
    const { engine, audio } = makeEngine();
    engine.setQueue(entries(2), 0, { autoplay: true, userInitiated: true });
    assert.equal(engine.state.status, 'loading');
    engine.toggle(true);
    assert.equal(engine.state.intent, 'paused');
    assert.equal(engine.state.status, 'paused');
    const calls = audio.playCalls;
    audio.readyState = 4;
    audio.emit('loadedmetadata');
    audio.emit('canplay');
    await tick();
    assert.equal(audio.playCalls, calls);
    assert.equal(engine.state.intent, 'paused');
});

test('AbortError is ignored', async () => {
    const { engine, audio, notices } = makeEngine();
    audio.playBehavior = () => Promise.reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
    engine.setQueue(entries(2), 0, { autoplay: true, userInitiated: true });
    await tick();
    assert.equal(engine.state.status, 'loading');
    assert.equal(notices.length, 0);
    assert.equal(audio.loadCalls, 0);
});

test('NotAllowedError blocks without auto-retry; next tap retries', async () => {
    const { engine, audio, notices } = makeEngine();
    let attempt = 0;
    audio.playBehavior = () => {
        attempt++;
        if (attempt === 1) {
            return Promise.reject(Object.assign(new Error('blocked'), { name: 'NotAllowedError' }));
        }
        return Promise.resolve();
    };
    engine.setQueue(entries(2), 0, { autoplay: true, userInitiated: true });
    await tick();
    assert.equal(engine.state.status, 'blocked');
    assert.deepEqual(notices.map((n) => n.code), ['blocked']);
    assert.equal(audio.playCalls, 1);

    engine.toggle(true);
    assert.equal(audio.playCalls, 2);
    await tick();
    assert.notEqual(engine.state.status, 'blocked');
});

test('network error retries same URL once, then succeeds', async () => {
    const { engine, audio } = makeEngine();
    engine.setQueue(entries(2), 0, { autoplay: true, userInitiated: true });
    audio.currentTime = 42;
    audio.error = { code: 2 };
    audio.emit('error');
    assert.equal(audio.loadCalls, 1);
    assert.equal(audio.playCalls, 2);
    assert.equal(audio.src, 'https://example.invalid/0.mp3'); // no cache-buster
    audio.readyState = 4;
    audio.emit('loadedmetadata');
    assert.equal(audio.currentTime, 42); // position preserved via pendingSeek
    audio.emit('playing');
    assert.equal(engine.state.status, 'playing');
    assert.equal(engine.state.consecutiveFailures, 0);
});

test('second failure skips to next track', async () => {
    const ctx = makeEngine();
    const { engine, audio, notices } = ctx;
    engine.setQueue(entries(3), 0, { autoplay: true, userInitiated: true });
    audio.error = { code: 4 };
    audio.emit('error'); // first failure -> one retry
    assert.equal(engine.currentEntry.key, 'track-0');
    audio.emit('error'); // trailing duplicate of the same failure: ignored
    assert.equal(engine.currentEntry.key, 'track-0');
    ctx.advanceNow(1000);
    audio.emit('error'); // genuine retry failure -> skip
    await tick();
    assert.equal(engine.currentEntry.key, 'track-1');
    assert.ok(notices.some((n) => n.code === 'track-failed-skip'));
});

test('play() rejection failure path: retry once then skip', async () => {
    const { engine, audio, notices } = makeEngine();
    let calls = 0;
    audio.playBehavior = () => {
        calls++;
        if (calls <= 2) {
            return Promise.reject(Object.assign(new Error('bad'), { name: 'NotSupportedError' }));
        }
        return Promise.resolve();
    };
    engine.setQueue(entries(3), 0, { autoplay: true, userInitiated: true });
    await tick(); // first rejection -> retry
    await tick(); // second rejection -> skip to track-1, which plays
    assert.equal(engine.currentEntry.key, 'track-1');
    assert.ok(notices.some((n) => n.code === 'track-failed-skip'));
});

test('consecutive failure cap stops playback', async () => {
    const { engine, audio, notices } = makeEngine();
    audio.playBehavior = () => Promise.reject(
        Object.assign(new Error('bad'), { name: 'NotSupportedError' }));
    engine.setQueue(entries(3), 0, { autoplay: true, userInitiated: true });
    for (let i = 0; i < 12; i++) await tick();
    assert.equal(engine.state.status, 'error');
    assert.equal(engine.state.intent, 'paused');
    assert.ok(notices.some((n) => n.code === 'all-failed'));
});

test('single failing track stops instead of looping', async () => {
    const { engine, audio } = makeEngine();
    audio.playBehavior = () => Promise.reject(
        Object.assign(new Error('bad'), { name: 'NotSupportedError' }));
    engine.setQueue(entries(1), 0, { autoplay: true, userInitiated: true });
    for (let i = 0; i < 6; i++) await tick();
    assert.equal(engine.state.status, 'error');
    assert.equal(engine.currentEntry.key, 'track-0');
});

test('repeat one restarts synchronously on ended; manual next still advances', () => {
    const { engine, audio } = makeEngine({ repeatMode: 'one' });
    engine.setQueue(entries(3), 1, { autoplay: true, userInitiated: true });
    audio.currentTime = 179;
    audio.ended = true;
    audio.emit('ended');
    assert.equal(engine.currentEntry.key, 'track-1');
    assert.equal(audio.currentTime, 0);
    assert.equal(audio.playCalls, 2);
    engine.next({ auto: false, userInitiated: true });
    assert.equal(engine.currentEntry.key, 'track-2');
});

test('repeat all wraps; repeat none ends paused at track start', () => {
    const a = makeEngine({ repeatMode: 'all' });
    a.engine.setQueue(entries(2), 1, { autoplay: true, userInitiated: true });
    a.audio.ended = true;
    a.audio.emit('ended');
    assert.equal(a.engine.currentEntry.key, 'track-0');

    const b = makeEngine({ repeatMode: 'none' });
    b.engine.setQueue(entries(2), 1, { autoplay: true, userInitiated: true });
    b.audio.currentTime = 180;
    b.audio.ended = true;
    b.audio.emit('ended');
    assert.equal(b.engine.state.status, 'ended');
    assert.equal(b.engine.state.intent, 'paused');
    assert.equal(b.audio.currentTime, 0);
    // Play again from ended state restarts the track.
    b.engine.toggle(true);
    assert.equal(b.engine.state.intent, 'playing');
});

test('manual next at end with repeat none stops', () => {
    const { engine, audio } = makeEngine();
    engine.setQueue(entries(2), 1, { autoplay: true, userInitiated: true });
    engine.next({ auto: false, userInitiated: true });
    assert.equal(engine.state.status, 'ended');
    assert.equal(audio.paused, true);
});

test('shuffle order is predetermined, next is known, prev walks heard order', () => {
    const { engine } = makeEngine({ shuffle: true, rng: () => 0 });
    engine.setQueue(entries(5), 2, { autoplay: true, userInitiated: true });
    assert.equal(engine.currentEntry.key, 'track-2');
    const peeked = engine.peekNextEntry({ auto: true });
    assert.ok(peeked);
    engine.next({ auto: false, userInitiated: true });
    assert.equal(engine.currentEntry.key, peeked.key);
    engine.prev({ userInitiated: true });
    assert.equal(engine.currentEntry.key, 'track-2');
});

test('toggling shuffle mid-playback keeps current track and rebuilds order', () => {
    const { engine } = makeEngine();
    engine.setQueue(entries(5), 1, { autoplay: true, userInitiated: true });
    engine.setShuffle(true);
    assert.equal(engine.currentEntry.key, 'track-1');
    assert.equal(engine.order[engine.orderPos], 1);
    assert.equal(engine.orderPos, 0);
    engine.setShuffle(false);
    assert.deepEqual(engine.order, [0, 1, 2, 3, 4]);
    assert.equal(engine.orderPos, 1);
});

test('prev restarts track when position > 3s, wraps only with repeat all', () => {
    const { engine, audio } = makeEngine();
    engine.setQueue(entries(3), 0, { autoplay: true, userInitiated: true });
    audio.currentTime = 30;
    engine.prev({ userInitiated: true });
    assert.equal(engine.currentEntry.key, 'track-0');
    assert.equal(audio.currentTime, 0);
    engine.prev({ userInitiated: true });
    assert.equal(engine.currentEntry.key, 'track-0'); // no wrap, repeat none
    engine.setRepeatMode('all');
    engine.prev({ userInitiated: true });
    assert.equal(engine.currentEntry.key, 'track-2');
});

test('pause then ended event does not advance', () => {
    const { engine, audio } = makeEngine();
    engine.setQueue(entries(3), 0, { autoplay: true, userInitiated: true });
    engine.pause();
    audio.ended = true;
    audio.emit('ended');
    assert.equal(engine.currentEntry.key, 'track-0');
    assert.equal(engine.state.intent, 'paused');
});

test('external pause event is reflected in intent/status', async () => {
    const { engine, audio } = makeEngine();
    engine.setQueue(entries(2), 0, { autoplay: true, userInitiated: true });
    await tick(); // play() promise settles
    audio.readyState = 4;
    audio.emit('playing');
    assert.equal(engine.state.status, 'playing');
    audio.paused = true;
    audio.emit('pause');
    assert.equal(engine.state.intent, 'paused');
    assert.equal(engine.state.status, 'paused');
});

test('seek before metadata is pending and applied on loadedmetadata', () => {
    const { engine, audio } = makeEngine();
    engine.setQueue(entries(2), 0, { autoplay: false });
    audio.readyState = 0;
    audio.currentTime = 0;
    engine.seekTo(60);
    audio.currentTime = 0; // browser ignored early seek
    audio.readyState = 1;
    audio.emit('loadedmetadata');
    assert.equal(audio.currentTime, 60);
    engine.seekBy(-10);
    assert.equal(audio.currentTime, 50);
});

test('start offset (silence skip) is applied without delaying play()', () => {
    const { engine, audio } = makeEngine({ getStartOffset: () => 8 });
    engine.setQueue(entries(2), 0, { autoplay: true, userInitiated: true });
    assert.equal(audio.playCalls, 1);
    audio.currentTime = 0;
    audio.readyState = 1;
    audio.emit('loadedmetadata');
    assert.equal(audio.currentTime, 8);
});

test('start offset is clamped before the end of a short track', () => {
    const { engine, audio } = makeEngine({ getStartOffset: () => 8 });
    audio.duration = 5;
    engine.setQueue(entries(2), 0, { autoplay: true, userInitiated: true });
    assert.equal(audio.playCalls, 1);
    audio.currentTime = 0;
    audio.readyState = 1;
    audio.emit('loadedmetadata');
    assert.equal(audio.currentTime, 4.75);
    engine.seekTo(99);
    assert.equal(audio.currentTime, 4.75);
});

test('watchdog recovers a stalled track preserving position', () => {
    const ctx = makeEngine();
    const { engine, audio } = ctx;
    engine.setQueue(entries(2), 0, { autoplay: true, userInitiated: true });
    audio.readyState = 2;
    audio.currentTime = 30;
    audio.emit('waiting');
    assert.equal(engine.state.status, 'buffering');
    ctx.advanceNow(21000);
    assert.equal(engine.checkStall(ctx.now), true);
    assert.equal(audio.loadCalls, 1);
    assert.equal(audio.playCalls, 2);
    audio.readyState = 4;
    audio.currentTime = 0;
    audio.emit('loadedmetadata');
    assert.equal(audio.currentTime, 30);
});

test('watchdog does nothing while paused, but recovers a frozen position even when readyState is healthy', () => {
    const ctx = makeEngine();
    const { engine, audio } = ctx;
    engine.setQueue(entries(2), 0, { autoplay: true, userInitiated: true });
    // "Shows playing but silent": readyState looks fine, position frozen.
    audio.readyState = 4;
    audio.currentTime = 12;
    ctx.advanceNow(60000);
    assert.equal(engine.checkStall(ctx.now), true);
    assert.equal(audio.loadCalls, 1);
    engine.pause();
    audio.readyState = 1;
    ctx.advanceNow(60000);
    assert.equal(engine.checkStall(ctx.now), false);
});

test('prefetch loads three tracks ahead, muted, never played, survives pause', () => {
    const { engine, preloaders } = makeEngine();
    engine.setQueue(entries(6), 0, { autoplay: true, userInitiated: true });
    assert.deepEqual(preloaders.map((p) => p.src), [
        'https://example.invalid/1.mp3',
        'https://example.invalid/2.mp3',
        'https://example.invalid/3.mp3',
    ]);
    for (const p of preloaders) {
        assert.equal(p.muted, true);
        assert.equal(p.preload, 'auto');
        assert.equal(p.playCalls, 0);
    }
    engine.pause();
    assert.deepEqual(preloaders.map((p) => p.src), [
        'https://example.invalid/1.mp3',
        'https://example.invalid/2.mp3',
        'https://example.invalid/3.mp3',
    ]);
    engine.setRepeatMode('one');
    // Repeat-one advances to the current track: nothing to prefetch.
    assert.ok(preloaders.every((p) => p.src === ''));
});

test('prefetch follows shuffle next track', () => {
    const { engine, preloaders } = makeEngine({ shuffle: true, rng: () => 0 });
    engine.setQueue(entries(5), 0, { autoplay: true, userInitiated: true });
    const peeked = engine.peekNextEntry({ auto: true });
    assert.equal(preloaders[0].src, peeked.url);
});

test('Media Session handlers, metadata, playbackState and positionState', async () => {
    const handlers = {};
    const session = {
        metadata: null,
        playbackState: 'none',
        positionState: null,
        setActionHandler(action, fn) { handlers[action] = fn; },
        setPositionState(state) { this.positionState = state; },
    };
    class FakeMediaMetadata {
        constructor(init) { Object.assign(this, init); }
    }
    const { engine, audio } = makeEngine({
        mediaSession: session,
        MediaMetadata: FakeMediaMetadata,
    });
    for (const action of ['play', 'pause', 'stop', 'previoustrack', 'nexttrack',
        'seekbackward', 'seekforward', 'seekto']) {
        assert.equal(typeof handlers[action], 'function', action);
    }
    engine.setQueue(entries(3), 0, { autoplay: true, userInitiated: true });
    assert.equal(session.metadata.title, 'Title 0');
    assert.equal(session.metadata.artist, 'Artist 0');
    assert.equal(session.playbackState, 'playing');

    handlers.nexttrack();
    assert.equal(engine.currentEntry.key, 'track-1');
    assert.equal(session.metadata.title, 'Title 1');

    audio.duration = 200;
    audio.currentTime = 50;
    audio.readyState = 4;
    audio.emit('loadedmetadata');
    assert.deepEqual(session.positionState, { duration: 200, playbackRate: 1, position: 50 });

    handlers.seekbackward({ seekOffset: 10 });
    assert.equal(audio.currentTime, 40);
    handlers.seekforward({});
    assert.equal(audio.currentTime, 50);
    handlers.seekto({ seekTime: 120 });
    assert.equal(audio.currentTime, 120);

    handlers.pause();
    assert.equal(engine.state.intent, 'paused');
    assert.equal(session.playbackState, 'paused');
    handlers.play();
    assert.equal(engine.state.intent, 'playing');
    audio.currentTime = 0;
    handlers.previoustrack();
    assert.equal(engine.currentEntry.key, 'track-0');
    handlers.stop();
    assert.equal(engine.state.status, 'idle');
    await tick();
});

test('positionState guards non-finite duration and clamps position', () => {
    const session = {
        metadata: null,
        playbackState: 'none',
        positionState: null,
        setActionHandler() {},
        setPositionState(state) { this.positionState = state; },
    };
    const { engine, audio } = makeEngine({ mediaSession: session });
    engine.setQueue(entries(1), 0, { autoplay: true, userInitiated: true });
    audio.duration = Infinity;
    audio.currentTime = 10;
    audio.emit('loadedmetadata');
    assert.equal(session.positionState, null);
    audio.duration = 100;
    audio.currentTime = 150;
    audio.emit('seeked');
    assert.equal(session.positionState.position, 100);
});

test('restore does not autoplay and restores position paused', () => {
    const { engine, audio } = makeEngine();
    engine.restore(entries(3), 1, { sourcePlaylistId: 'list-1', position: 77 });
    assert.equal(audio.playCalls, 0);
    assert.equal(engine.state.intent, 'paused');
    assert.equal(engine.state.status, 'paused');
    assert.equal(engine.currentEntry.key, 'track-1');
    audio.currentTime = 0;
    audio.readyState = 1;
    audio.emit('loadedmetadata');
    assert.equal(audio.currentTime, 77);
});

test('persist snapshots are emitted on track change and pause', () => {
    const { engine, events } = makeEngine();
    engine.setQueue(entries(2), 0, { sourcePlaylistId: 'list-1', autoplay: true, userInitiated: true });
    engine.pause();
    const snapshots = events.filter((e) => e.type === 'persist').map((e) => e.detail.snapshot);
    assert.ok(snapshots.length >= 2);
    assert.equal(snapshots[0].entryKey, 'track-0');
    assert.equal(snapshots[0].sourcePlaylistId, 'list-1');
    assert.equal(snapshots[0].musicId, 1);
    assert.equal(snapshots[0].vocalKey, 'vocal-0');
});

test('entries without URL are excluded; invalid start entry changes nothing', () => {
    const { engine, audio } = makeEngine();
    const list = entries(3);
    list[1] = { ...list[1], url: '' };
    assert.equal(engine.setQueue(list, 1, { autoplay: true }), false);
    assert.equal(engine.currentEntry, null);
    assert.equal(engine.setQueue(list, 0, { autoplay: true, userInitiated: true }), true);
    assert.equal(engine.state.queueLength, 2);
    audio.ended = true;
    audio.emit('ended');
    assert.equal(engine.currentEntry.key, 'track-2');
});

test('stop with clearQueue clears current track and metadata', () => {
    const session = {
        metadata: { title: 'x' },
        playbackState: 'playing',
        setActionHandler() {},
        setPositionState() {},
    };
    const { engine, audio, events } = makeEngine({ mediaSession: session });
    engine.setQueue(entries(2), 0, { autoplay: true, userInitiated: true });
    engine.stop({ clearQueue: true });
    assert.equal(engine.currentEntry, null);
    assert.equal(engine.state.status, 'idle');
    assert.equal(session.metadata, null);
    assert.equal(session.playbackState, 'none');
    assert.equal(audio.src, '');
    const snapshots = events.filter((e) => e.type === 'persist').map((e) => e.detail.snapshot);
    assert.equal(snapshots[snapshots.length - 1], null);
});

test('audioSession type is playback before play and not rewritten while unchanged', () => {
    let sets = 0;
    const audioSession = {};
    Object.defineProperty(audioSession, 'type', {
        set(value) { sets++; this._type = value; },
        get() { return this._type; },
    });
    const { engine } = makeEngine({ audioSession });
    engine.setQueue(entries(2), 0, { autoplay: true, userInitiated: true });
    engine.pause();
    engine.play(true);
    assert.equal(audioSession.type, 'playback');
    assert.equal(sets, 1);
});

test('destroy removes listeners and media handlers', () => {
    const handlers = {};
    const session = {
        setActionHandler(action, fn) { handlers[action] = fn; },
        setPositionState() {},
    };
    const { engine, audio } = makeEngine({ mediaSession: session });
    engine.setQueue(entries(2), 0, { autoplay: true, userInitiated: true });
    engine.destroy();
    assert.equal(handlers.play, null);
    audio.ended = true;
    audio.emit('ended');
    assert.equal(engine.currentEntry.key, 'track-0');
});


/* ------------------------------------------- resume-after-pause recovery */

test('audioSession type is re-asserted and muted/volume reset on every play', () => {
    const audioSession = { type: 'auto' };
    const { engine, audio } = makeEngine({ audioSession });
    engine.setQueue(entries(2), 0, { autoplay: true, userInitiated: true });
    assert.equal(audioSession.type, 'playback');

    engine.pause();
    // Simulate the OS resetting the session while backgrounded, plus an
    // externally altered element state.
    audioSession.type = 'ambient';
    audio.muted = true;
    audio.volume = 0;
    engine.play(true);
    assert.equal(audioSession.type, 'playback');
    assert.equal(audio.muted, false);
    assert.equal(audio.volume, 1);
});

test('resume while hidden reloads preserving position; short foreground resume does not', () => {
    let visible = true;
    const { engine, audio } = makeEngine({ isVisible: () => visible });
    engine.setQueue(entries(2), 0, { autoplay: true, userInitiated: true });
    audio.readyState = 4;
    audio.currentTime = 42;

    // Short foreground pause/resume: buffered element is left untouched.
    engine.pause();
    engine.play(true);
    assert.equal(audio.loadCalls, 0);
    assert.equal(audio.currentTime, 42);

    // Background pause, resume from the lock screen (page hidden):
    // reload first, position preserved, play() still synchronous.
    engine.pause();
    visible = false;
    const playsBefore = audio.playCalls;
    engine.play(true);
    assert.equal(audio.loadCalls, 1);
    assert.equal(audio.playCalls, playsBefore + 1);
    assert.equal(audio.currentTime, 42);
    assert.equal(engine.state.intent, 'playing');
});

test('resume after a long pause reloads even in the foreground', () => {
    const ctx = makeEngine();
    const { engine, audio } = ctx;
    engine.setQueue(entries(2), 0, { autoplay: true, userInitiated: true });
    audio.readyState = 4;
    audio.currentTime = 30;
    engine.pause();
    ctx.advanceNow(31000);
    engine.play(true);
    assert.equal(audio.loadCalls, 1);
    assert.equal(audio.currentTime, 30);
});

test('external pause then hidden resume reloads preserving position', () => {
    let visible = false;
    const { engine, audio } = makeEngine({ isVisible: () => visible });
    engine.setQueue(entries(2), 0, { autoplay: true, userInitiated: true });
    audio.readyState = 4;
    audio.currentTime = 25;
    audio.emit('playing');
    // OS interruption pauses the element externally.
    audio.paused = true;
    audio.emit('pause');
    assert.equal(engine.state.intent, 'paused');
    engine.play(true); // lock-screen play while hidden
    assert.equal(audio.loadCalls, 1);
    assert.equal(audio.currentTime, 25);
    assert.equal(engine.state.intent, 'playing');
});

test('early resume recovery reloads once when no progress follows a resume', () => {
    const ctx = makeEngine();
    const { engine, audio } = ctx;
    engine.setQueue(entries(2), 0, { autoplay: true, userInitiated: true });
    audio.readyState = 4;
    audio.currentTime = 42;
    engine.pause();
    engine.play(true);
    assert.equal(audio.loadCalls, 0);

    // Element claims to be ready but position never advances and no
    // `playing` event arrives: recover early instead of after 20s.
    ctx.advanceNow(6000);
    assert.equal(engine.checkStall(ctx.now), true);
    assert.equal(audio.loadCalls, 1);
    assert.equal(audio.currentTime, 42);

    // Bounded: a second silent period does not trigger another early
    // reload (the normal stall watchdog takes over from here).
    audio.readyState = 4;
    ctx.advanceNow(6000);
    assert.equal(engine.checkStall(ctx.now), false);
    assert.equal(audio.loadCalls, 1);
});

test('early resume recovery does not fire when playback progresses', () => {
    const ctx = makeEngine();
    const { engine, audio } = ctx;
    engine.setQueue(entries(2), 0, { autoplay: true, userInitiated: true });
    audio.readyState = 4;
    audio.currentTime = 42;
    engine.pause();
    engine.play(true);
    audio.currentTime = 48; // progress without a `playing` event
    ctx.advanceNow(6000);
    assert.equal(engine.checkStall(ctx.now), false);
    assert.equal(audio.loadCalls, 0);
});

/* ------------------------------------------- fallback source + preload */

function fallbackEntries(count) {
    return entries(count).map((entry, i) => ({
        ...entry,
        fallbackUrl: `https://fallback.invalid/${i}.mp3`,
        artworkFallbackUrl: `https://fallback.invalid/${i}.webp`,
    }));
}

function preloaderFor(preloaders, src) {
    const found = preloaders.filter((p) => p.src === src);
    assert.equal(found.length, 1, `preloader for ${src}`);
    return found[0];
}

function failPreload(preloaders, index) {
    preloaderFor(preloaders, `https://example.invalid/${index}.mp3`).emit('error');
    preloaderFor(preloaders, `https://fallback.invalid/${index}.mp3`).emit('error');
}

test('preload wraps around in repeat-all and is empty in repeat-one', () => {
    const a = makeEngine({ repeatMode: 'all' });
    a.engine.setQueue(entries(4), 2, { autoplay: true, userInitiated: true });
    assert.deepEqual(a.preloaders.map((p) => p.src), [
        'https://example.invalid/3.mp3',
        'https://example.invalid/0.mp3',
        'https://example.invalid/1.mp3',
    ]);

    const b = makeEngine({ repeatMode: 'one' });
    b.engine.setQueue(entries(4), 0, { autoplay: true, userInitiated: true });
    assert.equal(b.preloaders.length, 0);
});

test('preload primary failure retargets fallback; both failing skips the track', () => {
    const { engine, audio, preloaders, events, notices } = makeEngine();
    engine.setQueue(fallbackEntries(6), 0, { autoplay: true, userInitiated: true });

    // Track 1 primary preload fails -> same slot now loads the fallback.
    preloaderFor(preloaders, 'https://example.invalid/1.mp3').emit('error');
    assert.ok(preloaders.some((p) => p.src === 'https://fallback.invalid/1.mp3'));

    // Fallback also fails -> track 1 is known-unavailable and the window
    // extends to track 4 to keep three playable tracks preloaded.
    preloaderFor(preloaders, 'https://fallback.invalid/1.mp3').emit('error');
    assert.ok(preloaders.some((p) => p.src === 'https://example.invalid/4.mp3'));
    assert.deepEqual(engine.peekUpcomingEntries(3).map((e) => e.key),
        ['track-2', 'track-3', 'track-4']);

    audio.ended = true;
    audio.paused = true;
    audio.emit('ended');
    // Track 1 is skipped synchronously without ever becoming current
    // (so no track event, hence no speech announcement for it).
    assert.equal(engine.currentEntry.key, 'track-2');
    assert.equal(audio.src, 'https://example.invalid/2.mp3');
    const trackKeys = events.filter((e) => e.type === 'track').map((e) => e.detail.entry.key);
    assert.deepEqual(trackKeys, ['track-0', 'track-2']);
    assert.equal(notices.filter((n) => n.code === 'consecutive-skips').length, 0);
    assert.equal(engine.state.consecutiveSkips, 1);
});

test('three consecutive unavailable tracks notify once', () => {
    const { engine, audio, preloaders, notices } = makeEngine();
    engine.setQueue(fallbackEntries(8), 0, { autoplay: true, userInitiated: true });
    failPreload(preloaders, 1);
    failPreload(preloaders, 2);
    failPreload(preloaders, 3);

    audio.ended = true;
    audio.paused = true;
    audio.emit('ended');
    assert.equal(engine.currentEntry.key, 'track-4');
    const skipNotices = notices.filter((n) => n.code === 'consecutive-skips');
    assert.equal(skipNotices.length, 1);
    assert.equal(skipNotices[0].detail.consecutiveSkips, 3);

    // Successful playback resets the streak.
    audio.emit('playing');
    assert.equal(engine.state.consecutiveSkips, 0);
});

test('current track primary failure switches to fallback preserving position', async () => {
    const ctx = makeEngine();
    const { engine, audio } = ctx;
    engine.setQueue(fallbackEntries(3), 0, { autoplay: true, userInitiated: true });
    audio.currentTime = 42;
    audio.error = { code: 2 };
    audio.emit('error');
    assert.equal(engine.currentEntry.key, 'track-0');
    assert.equal(audio.src, 'https://fallback.invalid/0.mp3');
    assert.equal(engine.state.currentSource, 'fallback');
    audio.emit('loadedmetadata');
    assert.equal(audio.currentTime, 42);
    audio.emit('playing');
    assert.equal(engine.state.status, 'playing');

    // A later mid-track failure retries the fallback once, then skips.
    ctx.advanceNow(1000);
    audio.emit('error');
    assert.equal(engine.currentEntry.key, 'track-0');
    assert.equal(audio.src, 'https://fallback.invalid/0.mp3');
    ctx.advanceNow(1000);
    audio.emit('error');
    await tick();
    assert.equal(engine.currentEntry.key, 'track-1');
});

test('current track failing on both sources skips to next track', async () => {
    const ctx = makeEngine();
    const { engine, audio, notices } = ctx;
    engine.setQueue(fallbackEntries(3), 0, { autoplay: true, userInitiated: true });
    audio.error = { code: 4 };
    audio.emit('error'); // primary fails -> fallback attempt
    assert.equal(audio.src, 'https://fallback.invalid/0.mp3');
    ctx.advanceNow(1000);
    audio.emit('error'); // fallback fails -> skip
    await tick();
    assert.equal(engine.currentEntry.key, 'track-1');
    assert.ok(notices.some((n) => n.code === 'track-failed-skip'));
});

test('manual next skips unavailable; prev explicitly retries it from primary', () => {
    const { engine, audio, preloaders } = makeEngine();
    engine.setQueue(fallbackEntries(5), 0, { autoplay: true, userInitiated: true });
    failPreload(preloaders, 1);
    engine.next({ auto: false, userInitiated: true });
    assert.equal(engine.currentEntry.key, 'track-2');
    audio.currentTime = 0;
    engine.prev({ userInitiated: true });
    assert.equal(engine.currentEntry.key, 'track-1');
    assert.equal(audio.src, 'https://example.invalid/1.mp3');
});

test('known primary failure starts the track on the fallback source', () => {
    const { engine, audio, preloaders } = makeEngine();
    engine.setQueue(fallbackEntries(4), 0, { autoplay: true, userInitiated: true });
    preloaderFor(preloaders, 'https://example.invalid/1.mp3').emit('error');
    audio.ended = true;
    audio.paused = true;
    audio.emit('ended');
    assert.equal(engine.currentEntry.key, 'track-1');
    assert.equal(audio.src, 'https://fallback.invalid/1.mp3');
    assert.equal(engine.state.currentSource, 'fallback');
});
