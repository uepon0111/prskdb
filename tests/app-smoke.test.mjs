import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

/*
 * Integration smoke test with a dependency-free fake DOM/Audio/
 * speechSynthesis/fetch. It loads the real index.html body markup,
 * js/app-core.js, js/playback-engine.js and the inline script, then drives
 * the app the way a user would (clicks, inputs, track end, Escape).
 * It is not a substitute for real-browser/device verification.
 */

const repoDir = path.dirname(fileURLToPath(new URL('../index.html', import.meta.url)));
const indexHtml = fs.readFileSync(path.join(repoDir, 'index.html'), 'utf8');
const appCoreJs = fs.readFileSync(path.join(repoDir, 'js/app-core.js'), 'utf8');
const engineJs = fs.readFileSync(path.join(repoDir, 'js/playback-engine.js'), 'utf8');
const lyricsJs = fs.readFileSync(path.join(repoDir, 'js/lyrics.js'), 'utf8');
const recommendationsJs = fs.readFileSync(path.join(repoDir, 'js/recommendations.js'), 'utf8');
const inlineJs = indexHtml.match(/<script>([\s\S]*?)<\/script>/)[1];
const bodyHtml = indexHtml.match(/<body>([\s\S]*?)<script src=/)[1];

/* ------------------------------------------------------------- fake DOM */

const VOID_TAGS = new Set(['img', 'input', 'br', 'hr', 'meta', 'link', 'source']);

function parseAttributes(source) {
    const attrs = {};
    const re = /([a-zA-Z-]+)(?:="([^"]*)")?/g;
    let m;
    while ((m = re.exec(source))) attrs[m[1]] = m[2] ?? '';
    return attrs;
}

class FakeElement {
    constructor(tagName) {
        this.tagName = String(tagName).toUpperCase();
        this.children = [];
        this.parentNode = null;
        this.attributes = {};
        this.dataset = {};
        this.style = {
            setProperty(name, value) { this[name] = String(value); },
            removeProperty(name) { delete this[name]; }
        };
        this._classes = new Set();
        this._listeners = {};
        this._text = '';
        this.value = '';
        this.checked = false;
        this.disabled = false;
        this.indeterminate = false;
        this.tabIndex = -1;
        this.scrollWidth = 100;
        this.clientWidth = 100;
        this.rect = { top: 0, bottom: 100, left: 0, right: 100, width: 100, height: 100 };
        this.scrollIntoViewCalls = [];
        this.offsetParent = {};
        this.onclick = null;
        const self = this;
        this.classList = {
            add: (...names) => names.forEach(n => self._classes.add(n)),
            remove: (...names) => names.forEach(n => self._classes.delete(n)),
            contains: (name) => self._classes.has(name),
            toggle: (name, force) => {
                const next = force === undefined ? !self._classes.has(name) : !!force;
                if (next) self._classes.add(name); else self._classes.delete(name);
                return next;
            }
        };
    }
    get lastChild() { return this.children[this.children.length - 1] || null; }
    get className() { return [...this._classes].join(' '); }
    set className(value) {
        this._classes = new Set(String(value).split(/\s+/).filter(Boolean));
    }
    get id() { return this.attributes.id || ''; }
    set id(value) { this.attributes.id = String(value); }
    get isConnected() {
        let node = this;
        while (node.parentNode) node = node.parentNode;
        return node.tagName === 'BODY';
    }
    get textContent() {
        return this._text + this.children.map(c => c.textContent).join('');
    }
    set textContent(value) {
        this._text = String(value ?? '');
        this.children.forEach(c => { c.parentNode = null; });
        this.children = [];
    }
    set innerHTML(html) {
        this.children.forEach(c => { c.parentNode = null; });
        this.children = [];
        this._text = '';
        if (html) parseInto(this, String(html));
    }
    get innerHTML() { return this.textContent; }
    setAttribute(name, value) {
        this.attributes[name] = String(value);
        if (name === 'class') this.className = value;
        if (name.startsWith('data-')) {
            const key = name.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
            this.dataset[key] = String(value);
        }
    }
    getAttribute(name) { return this.attributes[name] ?? null; }
    removeAttribute(name) { delete this.attributes[name]; }
    appendChild(child) {
        if (child.tagName === '#FRAGMENT') {
            [...child.children].forEach(c => this.appendChild(c));
            return child;
        }
        if (child.parentNode) child.remove();
        child.parentNode = this;
        this.children.push(child);
        return child;
    }
    append(...children) { children.forEach(c => this.appendChild(c)); }
    prepend(child) {
        if (child.parentNode) child.remove();
        child.parentNode = this;
        this.children.unshift(child);
    }
    insertBefore(child, reference) {
        if (child.tagName === '#FRAGMENT') {
            [...child.children].forEach(c => this.insertBefore(c, reference));
            return child;
        }
        if (child.parentNode) child.remove();
        const index = this.children.indexOf(reference);
        child.parentNode = this;
        if (index < 0) this.children.push(child);
        else this.children.splice(index, 0, child);
        return child;
    }
    remove() {
        if (!this.parentNode) return;
        const siblings = this.parentNode.children;
        const index = siblings.indexOf(this);
        if (index >= 0) siblings.splice(index, 1);
        this.parentNode = null;
    }
    addEventListener(type, handler) {
        (this._listeners[type] ||= []).push(handler);
    }
    removeEventListener(type, handler) {
        const list = this._listeners[type] || [];
        const index = list.indexOf(handler);
        if (index >= 0) list.splice(index, 1);
    }
    dispatch(type, event = {}) {
        const evt = {
            type, target: this, currentTarget: this,
            preventDefault() {}, stopPropagation() {},
            ...event
        };
        if (type === 'click' && typeof this.onclick === 'function') this.onclick(evt);
        [...(this._listeners[type] || [])].forEach(handler => handler(evt));
        // Bubble clicks/keys to ancestors like a browser.
        if ((type === 'click' || type === 'keydown') && this.parentNode &&
            this.parentNode.tagName !== 'BODY') {
            this.parentNode.dispatch(type, { ...event, target: this });
        }
        return evt;
    }
    click() { this.dispatch('click'); }
    focus() { this._focused = true; }
    getBoundingClientRect() { return this.rect; }
    scrollIntoView(options) { this.scrollIntoViewCalls.push(options); }
    contains(other) {
        let node = other;
        while (node) { if (node === this) return true; node = node.parentNode; }
        return false;
    }
    closest(selector) {
        let node = this;
        while (node && node.tagName !== 'BODY') {
            if (matchesSelector(node, selector)) return node;
            node = node.parentNode;
        }
        return null;
    }
    querySelector(selector) { return queryAll(this, selector)[0] || null; }
    querySelectorAll(selector) { return queryAll(this, selector); }
}

function matchesSimple(el, simple) {
    if (!el || el.tagName === '#FRAGMENT') return false;
    const tokens = simple.match(/([a-zA-Z][\w-]*)|([.#][\w-]+)|(\[(?:[^\]"]|"(?:\\.|[^"\\])*")+\])/g) || [];
    return tokens.every(token => {
        if (token.startsWith('.')) return el._classes.has(token.slice(1));
        if (token.startsWith('#')) return el.id === token.slice(1);
        if (token.startsWith('[')) {
            const inner = token.slice(1, -1);
            const eq = inner.indexOf('=');
            if (eq < 0) return el.getAttribute(inner) !== null ||
                el.dataset[inner.replace(/^data-/, '')] !== undefined;
            const name = inner.slice(0, eq);
            const value = JSON.parse(inner.slice(eq + 1));
            if (name.startsWith('data-')) {
                const key = name.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
                return String(el.dataset[key] ?? '') === value;
            }
            return el.getAttribute(name) === value;
        }
        return el.tagName === token.toUpperCase();
    });
}

function matchesSelector(el, selector) {
    const parts = [];
    let depth = 0; let inQuote = false; let current = '';
    for (const ch of selector) {
        if (ch === '"' && current.at(-1) !== '\\') inQuote = !inQuote;
        if (!inQuote && ch === '[') depth++;
        if (!inQuote && ch === ']') depth--;
        if (ch === ',' && !inQuote && depth === 0) { parts.push(current); current = ''; }
        else current += ch;
    }
    parts.push(current);
    return parts.some(part => {
        const simples = part.trim().split(/\s+/).filter(Boolean);
        if (!matchesSimple(el, simples[simples.length - 1])) return false;
        let ancestor = el.parentNode;
        for (let i = simples.length - 2; i >= 0; i--) {
            while (ancestor && !matchesSimple(ancestor, simples[i])) {
                ancestor = ancestor.parentNode;
            }
            if (!ancestor) return false;
            ancestor = ancestor.parentNode;
        }
        return true;
    });
}

function queryAll(root, selector) {
    const results = [];
    const walk = (node) => {
        node.children.forEach(child => {
            if (matchesSelector(child, selector)) results.push(child);
            walk(child);
        });
    };
    walk(root);
    return results;
}

function parseInto(root, html) {
    const stack = [root];
    const tokenRe = /<!--[\s\S]*?-->|<(\/?)([a-zA-Z][\w-]*)((?:\s+[a-zA-Z-]+(?:="[^"]*")?)*)\s*(\/?)>|([^<]+)/g;
    let m;
    while ((m = tokenRe.exec(html))) {
        if (m[5] !== undefined) {
            const text = m[5].trim();
            if (text) stack[stack.length - 1]._text += text;
            continue;
        }
        const [, closing, tag, attrSource, selfClosing] = m;
        if (!tag) continue;
        const tagName = tag.toLowerCase();
        if (closing) {
            for (let i = stack.length - 1; i > 0; i--) {
                if (stack[i].tagName === tagName.toUpperCase()) {
                    stack.length = i;
                    break;
                }
            }
            continue;
        }
        const el = new FakeElement(tagName);
        const attrs = parseAttributes(attrSource || '');
        Object.entries(attrs).forEach(([name, value]) => el.setAttribute(name, value));
        if (attrs.style) {
            attrs.style.split(';').forEach(decl => {
                const [prop, val] = decl.split(':').map(x => x && x.trim());
                if (prop && val) {
                    el.style[prop.replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = val;
                }
            });
        }
        if (attrs.value !== undefined) el.value = attrs.value;
        if (attrs.checked !== undefined) el.checked = true;
        if (attrs.hidden !== undefined) el.hidden = true;
        stack[stack.length - 1].appendChild(el);
        if (!VOID_TAGS.has(tagName) && !selfClosing) stack.push(el);
    }
    // Selects default to their first option like a browser.
    queryAll(root, 'select').forEach(select => {
        const options = queryAll(select, 'option');
        const selected = options.find(o => o.getAttribute('selected') !== null);
        select.value = (selected || options[0])?.getAttribute('value') ?? '';
    });
}

/* --------------------------------------------------------- fake browser */

class FakeAudio {
    constructor() {
        this.src = '';
        this.preload = '';
        this.playsInline = false;
        this.muted = false;
        this.duration = 30;
        this.currentTime = 0;
        this.readyState = 4;
        this.paused = true;
        this.ended = false;
        this.playbackRate = 1;
        this.playCalls = 0;
        this._listeners = {};
        FakeAudio.instances.push(this);
    }
    addEventListener(type, handler) { (this._listeners[type] ||= []).push(handler); }
    removeEventListener(type, handler) {
        const list = this._listeners[type] || [];
        const index = list.indexOf(handler);
        if (index >= 0) list.splice(index, 1);
    }
    dispatch(type) {
        [...(this._listeners[type] || [])].forEach(handler => handler({ type, target: this }));
    }
    play() {
        this.playCalls += 1;
        this.paused = false;
        this.ended = false;
        queueMicrotask(() => { this.dispatch('play'); this.dispatch('playing'); });
        return Promise.resolve();
    }
    pause() {
        this.paused = true;
        queueMicrotask(() => this.dispatch('pause'));
    }
    load() {}
    removeAttribute(name) { if (name === 'src') this.src = ''; }
}
FakeAudio.instances = [];

function makeFixtures() {
    const musics = [];
    const vocals = [];
    const difficulties = [];
    const tags = [];
    for (let id = 1; id <= 100; id++) {
        musics.push({
            id,
            title: id === 1 ? 'Tell Your World' : `曲${id}`,
            pronunciation: id === 1 ? 'てるゆあわーるど' : `きょく${id}`,
            lyricist: 'kz', composer: 'kz', arranger: 'kz',
            publishedAt: Date.UTC(2020, 0, id),
            isNewlyWrittenMusic: id % 2 === 0
        });
        vocals.push({
            musicId: id, assetbundleName: `v${id}_sekai`, musicVocalType: 'sekai',
            characters: [{ characterType: 'game_character', characterId: 1 }]
        });
        if (id === 1) {
            vocals.push({
                musicId: 1, assetbundleName: 'v1_vs', musicVocalType: 'virtual_singer',
                characters: [{ characterType: 'game_character', characterId: 3 }]
            });
        }
        difficulties.push({ musicId: id, musicDifficulty: 'easy', playLevel: 5, totalNoteCount: 100 });
        tags.push({ musicId: id, musicTag: 'vocaloid' });
    }
    return {
        'musics.json': musics,
        'musicDifficulties.json': difficulties,
        'musicVocals.json': vocals,
        'gameCharacters.json': [
            { id: 1, firstName: '星乃', givenName: '一歌' },
            { id: 3, firstName: '初音', givenName: 'ミク' }
        ],
        'outsideCharacters.json': [],
        'musicTags.json': tags,
        'musicOriginals.json': []
    };
}

async function bootApp({ storageSeed = {}, fixtures = makeFixtures(), fetchOverride = null } = {}) {
    FakeAudio.instances = [];
    const body = new FakeElement('body');
    parseInto(body, bodyHtml);
    const documentListeners = {};
    const document = {
        body,
        visibilityState: 'visible',
        activeElement: null,
        createElement: (tag) => new FakeElement(tag),
        createDocumentFragment: () => new FakeElement('#fragment'),
        createTextNode: (text) => {
            const node = new FakeElement('#text');
            node._text = String(text);
            return node;
        },
        getElementById: (id) => queryAll(body, `#${id}`)[0] || null,
        querySelector: (sel) => queryAll(body, sel)[0] || null,
        querySelectorAll: (sel) => queryAll(body, sel),
        addEventListener: (type, handler) => { (documentListeners[type] ||= []).push(handler); },
        execCommand: () => true
    };

    const storage = new Map(Object.entries(storageSeed));
    const localStorage = {
        getItem: (key) => storage.has(key) ? storage.get(key) : null,
        setItem: (key, value) => storage.set(key, String(value)),
        removeItem: (key) => storage.delete(key)
    };

    const spoken = [];
    const speechSynthesis = {
        speaking: false, pending: false, paused: false, cancelCalls: 0,
        speak(utterance) {
            spoken.push(utterance);
            this.speaking = true;
            queueMicrotask(() => utterance.onstart && utterance.onstart());
        },
        cancel() { this.cancelCalls++; this.speaking = false; this.pending = false; },
        resume() { this.paused = false; },
        getVoices: () => [{ lang: 'ja-JP', name: 'Kyoko', default: true }],
        addEventListener() {}
    };
    class FakeUtterance {
        constructor(text) { this.text = text; }
    }

    const observers = [];
    class FakeIntersectionObserver {
        constructor(callback) { this.callback = callback; this.observed = []; observers.push(this); }
        observe(el) { this.observed.push(el); }
        unobserve(el) { this.observed = this.observed.filter(x => x !== el); }
        disconnect() { this.observed = []; }
        trigger() { this.callback([{ isIntersecting: true }]); }
    }

    const windowListeners = {};
    const scrollToCalls = [];
    const sandbox = {
        console,
        // Unref app timers (watchdog, speech schedule) so they cannot keep
        // the test process alive after the assertions finish.
        setTimeout: (fn, ms, ...args) => { const t = setTimeout(fn, ms, ...args); t.unref(); return t; },
        clearTimeout,
        setInterval: (fn, ms, ...args) => { const t = setInterval(fn, ms, ...args); t.unref(); return t; },
        clearInterval,
        queueMicrotask, performance, URL, TextEncoder, TextDecoder,
        CompressionStream, DecompressionStream,
        atob, btoa, crypto: globalThis.crypto,
        document, localStorage, speechSynthesis, HTMLElement: FakeElement,
        SpeechSynthesisUtterance: FakeUtterance,
        Audio: FakeAudio,
        IntersectionObserver: FakeIntersectionObserver,
        requestAnimationFrame: (cb) => { cb(); return 1; },
        confirm: () => true,
        fetch: async (url) => {
            if (fetchOverride) {
                const overridden = await fetchOverride(String(url), fixtures);
                if (overridden) return overridden;
            }
            const name = String(url).split('/').pop();
            if (!(name in fixtures)) return { ok: false, status: 404, json: async () => null };
            return { ok: true, status: 200, json: async () => fixtures[name] };
        },
        navigator: {
            userActivation: { isActive: true },
            mediaSession: {
                metadata: null, playbackState: 'none',
                setActionHandler() {}, setPositionState() {}
            },
            clipboard: { writeText: async () => {} }
        },
        location: { href: 'https://example.test/prskdb/', reload() {} },
        isSecureContext: true,
        innerHeight: 800,
        scrollTo(options) { scrollToCalls.push(options); },
        addEventListener: (type, handler) => { (windowListeners[type] ||= []).push(handler); }
    };
    sandbox.window = sandbox;
    sandbox.globalThis = sandbox;
    sandbox.navigator = sandbox.navigator;
    vm.createContext(sandbox);
    vm.runInContext(appCoreJs, sandbox);
    vm.runInContext(engineJs, sandbox);
    vm.runInContext(lyricsJs, sandbox);
    vm.runInContext(recommendationsJs, sandbox);
    vm.runInContext(inlineJs, sandbox);

    const tick = async (times = 6) => {
        for (let i = 0; i < times; i++) await new Promise(r => setTimeout(r, 0));
    };
    (windowListeners.DOMContentLoaded || []).forEach(handler => handler());
    await tick(10);

    return {
        sandbox, document, storage, spoken, observers, tick, speechSynthesis,
        scrollToCalls,
        byId: (id) => document.getElementById(id),
        dispatchDocument: (type, event = {}) => {
            (documentListeners[type] || []).forEach(handler => handler({
                type, target: body, preventDefault() {}, stopPropagation() {}, ...event
            }));
        },
        audio: () => FakeAudio.instances.find(a => !a.muted) || FakeAudio.instances[0]
    };
}

/* ---------------------------------------------------------------- tests */

test('smoke: library renders progressively on entry and search filter applies', async () => {
    const app = await bootApp();
    // The hidden library is not rendered during init (home is initial);
    // entering it renders the first progressive batch.
    assert.equal(app.byId('music-list').querySelectorAll('.music-item').length, 0);
    app.byId('menu-view-list').click();
    const list = app.byId('music-list');
    assert.equal(list.querySelectorAll('.music-item').length, 40);
    // Sentinel intersection appends the rest.
    app.observers.at(-1).trigger();
    assert.equal(list.querySelectorAll('.music-item').length, 100);

    app.byId('btn-filter').click();
    assert.ok(app.byId('filter-panel').classList.contains('show'));
    const search = app.byId('search-input');
    search.value = 'てるゆあ';
    search.dispatch('input');
    app.byId('btn-apply-list-filters').click();
    const cards = list.querySelectorAll('.music-item');
    assert.equal(cards.length, 1);
    assert.match(cards[0].textContent, /Tell Your World/);

    app.byId('btn-filter').click();
    app.byId('btn-reset-list-filters').click();
    app.byId('btn-apply-list-filters').click();
    assert.equal(list.querySelectorAll('.music-item').length, 40);
});

test('smoke: detail modal selection, playback, speech start, pause/resume', async () => {
    const app = await bootApp();
    const list = app.byId('music-list');
    // Newest first: song 100 is first; find Tell Your World by search instead.
    app.byId('btn-filter').click();
    const search = app.byId('search-input');
    search.value = 'tell';
    search.dispatch('input');
    app.byId('btn-apply-list-filters').click();
    list.querySelectorAll('.music-item')[0].click();
    assert.ok(app.byId('detail-modal').classList.contains('show'));
    const vocalButtons = app.byId('modal-vocal-selector').querySelectorAll('.vocal-btn');
    assert.equal(vocalButtons.length, 2);
    vocalButtons[1].click(); // virtual singer version, selection only
    assert.equal(app.audio().playCalls, 0); // selection alone never plays

    app.byId('play-pause-btn').click();
    await app.tick();
    const audio = app.audio();
    assert.ok(audio.src.includes('v1_vs'));
    assert.ok(audio.playCalls >= 1);
    assert.ok(app.spoken.length >= 1);
    assert.match(app.spoken.at(-1).text, /タイトル、てるゆあわーるど/);
    assert.ok(app.byId('mini-player').classList.contains('show'));

    app.byId('btn-close-modal').click();
    assert.equal(app.byId('detail-modal').classList.contains('show'), false);
    assert.equal(audio.paused, false); // closing modal does not pause

    app.byId('mini-play-pause-btn').click();
    await app.tick();
    assert.equal(audio.paused, true);
    // The active announcement is cancelled on pause...
    assert.equal(app.speechSynthesis.cancelCalls, 1);
    app.byId('mini-play-pause-btn').click();
    await app.tick();
    assert.equal(audio.paused, false);
    app.byId('mini-play-pause-btn').click();
    await app.tick();
    assert.equal(audio.paused, true);
    // ...but pausing again with nothing speaking must not call cancel()
    // on the shared audio session.
    assert.equal(app.speechSynthesis.cancelCalls, 1);
    app.byId('mini-play-pause-btn').click();
    await app.tick();
    assert.equal(audio.paused, false);
    // Playback state persisted for restore.
    const saved = JSON.parse(app.storage.get('sekaiMusicPlaybackState_v1'));
    assert.equal(String(saved.musicId), '1');
    assert.equal(saved.vocalKey, 'v1_vs');
});

test('smoke: playlist playback advances synchronously on ended', async () => {
    const app = await bootApp();
    app.byId('menu-view-player').click();
    const selectButtons = app.byId('playlist-card-grid').querySelectorAll('.primary-btn');
    selectButtons[0].click(); // 全曲
    const playerList = app.byId('player-music-list');
    const cards = playerList.querySelectorAll('.music-item');
    assert.ok(cards.length > 0);
    cards[0].click();
    await app.tick();
    const audio = app.audio();
    const firstSrc = audio.src;
    const playsBefore = audio.playCalls;
    audio.ended = true;
    audio.dispatch('ended');
    // Next track src + play() happen synchronously in the ended handler.
    assert.notEqual(audio.src, firstSrc);
    assert.equal(audio.playCalls, playsBefore + 1);
    await app.tick();
    assert.equal(playerList.querySelectorAll('.music-item.playing').length, 1);
});

test('smoke: settings Escape returns home with controls restored', async () => {
    const app = await bootApp();
    app.byId('menu-view-settings').click();
    assert.equal(app.byId('settings-view-container').style.display, 'block');
    assert.equal(app.byId('list-only-controls').style.display, 'none');
    // Speech toggle persists.
    const toggle = app.byId('speech-enabled-toggle');
    toggle.checked = false;
    toggle.dispatch('change');
    assert.equal(JSON.parse(app.storage.get('speechInfoSettings')).enabled, false);
    // Escape returns to the home view (the initial screen in the new IA).
    app.dispatchDocument('keydown', { key: 'Escape' });
    assert.equal(app.byId('home-view-container').style.display, 'block');
    assert.equal(app.byId('settings-view-container').style.display, 'none');
    // Library controls come back when the library is opened again.
    app.byId('menu-view-list').click();
    assert.equal(app.byId('list-view-container').style.display, 'block');
    assert.equal(app.byId('list-only-controls').style.display, 'flex');
});

test('smoke: playlist create/save and share v3 import', async () => {
    const app = await bootApp();
    app.byId('menu-view-player').click();
    // Single create entry: the dashed card (the old header button was a duplicate).
    assert.equal(app.byId('playlist-create-btn'), null);
    app.byId('playlist-card-grid').querySelectorAll('.playlist-new-card')[0].click();
    assert.ok(app.byId('playlist-picker-modal').classList.contains('show'));
    app.byId('playlist-name-input').value = 'テストリスト';
    const firstItem = app.byId('playlist-picker-list').querySelectorAll('.playlist-picker-item')[0];
    const vocalCheckbox = firstItem.querySelector('[data-role="vocal-selection"]');
    vocalCheckbox.checked = true;
    vocalCheckbox.dispatch('change');
    app.byId('playlist-picker-save').click();
    const playlists = JSON.parse(app.storage.get('sekaiMusicPlaylists_v1'));
    const created = playlists.find(p => p.name === 'テストリスト');
    assert.ok(created);
    assert.equal(created.tracks.length, 1);

    // Import a v3 share code.
    const core = app.sandbox.window.AppCore;
    const code = await core.encodePlaylistForSharing({
        ...core.createPlaylist({ id: 'share-src', name: '共有リスト' }),
        tracks: [
            { songId: '1', vocalKey: 'v1_vs' },
            { songId: '2', vocalKey: 'v2_sekai' }
        ]
    });
    assert.ok(code.startsWith('SMP3'));
    app.byId('playlist-import-btn').click();
    app.byId('playlist-share-textarea').value = code;
    app.byId('playlist-share-import').click();
    await app.tick();
    const after = JSON.parse(app.storage.get('sekaiMusicPlaylists_v1'));
    const imported = after.find(p => p.name === '共有リスト');
    assert.ok(imported);
    assert.deepEqual(imported.tracks, [
        { songId: '1', vocalKey: 'v1_vs' },
        { songId: '2', vocalKey: 'v2_sekai' }
    ]);
});

test('smoke: truncated/corrupt/old share codes notify and import nothing', async () => {
    const app = await bootApp();
    const core = app.sandbox.window.AppCore;
    const code = await core.encodePlaylistForSharing({
        ...core.createPlaylist({ id: 'share-src', name: '共有リスト' }),
        tracks: Array.from({ length: 20 }, (_, i) => ({
            songId: String(i + 1),
            vocalKey: `v${i + 1}_sekai`
        }))
    });
    app.byId('menu-view-player').click();
    app.byId('playlist-import-btn').click();
    const before = app.storage.get('sekaiMusicPlaylists_v1');
    const textarea = app.byId('playlist-share-textarea');
    const toast = () => app.byId('app-toast').textContent;

    textarea.value = code.slice(0, Math.floor(code.length / 2));
    app.byId('playlist-share-import').click();
    await app.tick();
    assert.match(toast(), /途中で切れている/);
    assert.equal(app.storage.get('sekaiMusicPlaylists_v1'), before);

    const mid = Math.floor(code.length / 2);
    textarea.value = code.slice(0, mid) + (code[mid] === 'A' ? 'B' : 'A') + code.slice(mid + 1);
    app.byId('playlist-share-import').click();
    await app.tick();
    assert.match(toast(), /破損している/);
    assert.equal(app.storage.get('sekaiMusicPlaylists_v1'), before);

    textarea.value = core.utf8ToBase64(JSON.stringify({
        format: 'sekai-music-playlist', version: 1,
        playlist: { name: '旧共有', songIds: ['1', '2'] }
    }));
    app.byId('playlist-share-import').click();
    await app.tick();
    assert.match(toast(), /旧形式/);
    assert.equal(app.storage.get('sekaiMusicPlaylists_v1'), before);
});

test('smoke: legacy storage migrates and playback state restores paused', async () => {
    const legacy = JSON.stringify([
        { id: 'default-all', name: '全曲', default: true, songIds: ['1', '2'], tracks: [] },
        { id: 'old-1', name: 'レガシー', songIds: ['1', '2'] }
    ]);
    const state = JSON.stringify({
        sourcePlaylistId: 'old-1', entryKey: '["1","v1_sekai"]',
        musicId: '1', vocalKey: 'v1_sekai', position: 12
    });
    const app = await bootApp({
        storageSeed: {
            sekaiMusicPlaylists_v1: legacy,
            sekaiMusicPlaybackState_v1: state
        }
    });
    // Restored paused: no autoplay, mini player shows the track.
    assert.equal(FakeAudio.instances.every(a => a.playCalls === 0), true);
    assert.match(app.byId('mini-title').textContent, /Tell Your World/);
    // Legacy playlist opens with migrated default-vocal tracks.
    app.byId('menu-view-player').click();
    const cards = app.byId('playlist-card-grid').querySelectorAll('.playlist-card');
    const legacyCard = cards.find(c => c.textContent.includes('レガシー'));
    legacyCard.querySelector('.primary-btn').click();
    assert.equal(app.byId('player-music-list').querySelectorAll('.music-item').length, 2);
});

test('smoke: corrupt playlist JSON is backed up, app still starts', async () => {
    const app = await bootApp({
        storageSeed: { sekaiMusicPlaylists_v1: '{broken json' }
    });
    assert.equal(app.storage.get('sekaiMusicPlaylists_v1:corrupt-backup'), '{broken json');
    app.byId('menu-view-list').click();
    assert.ok(app.byId('music-list').querySelectorAll('.music-item').length > 0);
});

test('smoke: end-timing speech does not block track transition', async () => {
    const speech = JSON.stringify({
        enabled: true, rate: 1, title: true, musicId: true, unitTag: true,
        credits: true, publishedAt: true, vocalCharacters: true,
        order: ['title', 'musicId', 'unitTag', 'credits', 'publishedAt', 'vocalCharacters'],
        timing: 'end'
    });
    const app = await bootApp({ storageSeed: { speechInfoSettings: speech } });
    app.byId('menu-view-player').click();
    app.byId('playlist-card-grid').querySelectorAll('.primary-btn')[0].click();
    app.byId('player-music-list').querySelectorAll('.music-item')[0].click();
    await app.tick();
    const audio = app.audio();
    audio.currentTime = 29;
    audio.dispatch('timeupdate');
    await app.tick();
    assert.ok(app.spoken.some(u => u.volume === 1));
    const srcBefore = audio.src;
    const playsBefore = audio.playCalls;
    audio.ended = true;
    audio.dispatch('ended'); // speech still "speaking"; transition must proceed
    assert.notEqual(audio.src, srcBefore);
    assert.equal(audio.playCalls, playsBefore + 1);
});

test('smoke: master data falls back to Uni when the primary source fails', async () => {
    const app = await bootApp({
        fetchOverride: async (url, fixtures) => {
            if (url === 'https://jp-master.unipjsk.com/api/version') {
                return { ok: true, status: 200, json: async () => ({ dataVersion: '9.9.9' }) };
            }
            if (url === 'https://jp-master.unipjsk.com/api/master/9.9.9/musics') {
                return { ok: true, status: 200, json: async () => fixtures['musics.json'] };
            }
            if (url.endsWith('/musics.json')) {
                return { ok: false, status: 404, json: async () => null };
            }
            return null;
        },
    });
    app.byId('menu-view-list').click();
    assert.equal(app.byId('music-list').querySelectorAll('.music-item').length, 40);
    // Recovered via fallback: no partial-data warning banner.
    assert.ok(!app.document.body.textContent.includes('一部のデータが読み込めませんでした'));
});

test('smoke: jacket error chain goes primary -> Uni webp -> Uni png -> retry -> placeholder', async () => {
    const app = await bootApp();
    const img = app.byId('mini-jacket');
    img.src = 'https://storage.sekai.best/sekai-jp-assets/music/jacket/jacket_s_001/jacket_s_001.webp';
    app.sandbox.handleImageError(img);
    assert.equal(img.src, 'https://assets.unipjsk.com/startapp/music/jacket/jacket_s_001/jacket_s_001.webp');
    app.sandbox.handleImageError(img);
    assert.equal(img.src, 'https://assets.unipjsk.com/startapp/music/jacket/jacket_s_001/jacket_s_001.png');
    app.sandbox.handleImageError(img);
    assert.match(img.src, /^https:\/\/storage\.sekai\.best\/sekai-jp-assets\/music\/jacket\/jacket_s_001\/jacket_s_001\.webp\?t=\d+$/);
    app.sandbox.handleImageError(img);
    assert.ok(img.src.startsWith('data:image/svg+xml'));
});

test('smoke: playback preloads three tracks ahead and audio falls back to Uni', async () => {
    const app = await bootApp();
    app.byId('menu-view-player').click();
    app.byId('playlist-card-grid').querySelectorAll('.primary-btn')[0].click(); // 全曲
    app.byId('player-music-list').querySelectorAll('.music-item')[0].click();
    await app.tick();

    const audio = app.audio();
    assert.ok(audio.src.includes('storage.sekai.best'));
    const preloaders = FakeAudio.instances.filter((a) => a.muted && a.src);
    assert.equal(preloaders.length, 3);
    assert.ok(preloaders.every((p) => p.src.includes('storage.sekai.best')));
    assert.ok(preloaders.every((p) => p.playCalls === 0));

    // Primary audio failure switches the current track to the Uni source.
    audio.dispatch('error');
    await app.tick();
    assert.ok(audio.src.startsWith('https://assets.unipjsk.com/ondemand/music/long/'));
});

test('smoke: lyrics panel and modal section render singers, icons and sync', async () => {
    const payload = {
        musicId: 1, duration: 30, vocalId: null, assetbundle: 'v1_sekai',
        format: 'bilingual_json',
        performers: [{ performerId: '歌唱者-01', name: '星乃一歌', characterId: 1 }],
        lines: [
            {
                start: 1, end: 5, text: 'あいうえお',
                segments: [{ text: 'あいうえお', performerIds: ['歌唱者-01'] }],
                words: [
                    { from: 0, to: 2, start: 1, end: 3 },
                    { from: 2, to: 5, start: 3, end: 5 }
                ],
                ruby: [{ from: 0, to: 1, reading: 'あ' }]
            },
            {
                start: 6, end: 10, text: 'かきくけこ',
                segments: [{ text: 'かきくけこ', performerIds: ['歌唱者-01'] }]
            }
        ],
        versions: [{
            vocalId: 999, assetbundle: 'v1_vs', duration: 30, source: 'A',
            performers: [{ performerId: '歌唱者-03', name: '初音ミク', characterId: 3 }],
            singers: [
                { row: 0, segments: [{ text: 'あいうえお', performerIds: ['歌唱者-03'] }] },
                { row: 1, segments: [{ text: 'かきくけこ', performerIds: ['歌唱者-03'] }] }
            ]
        }],
        sources: [['https://example.test/wiki/Song?oldid=1', 'CC BY-SA 4.0',
            'https://creativecommons.org/licenses/by-sa/4.0/']]
    };
    const app = await bootApp({
        fetchOverride: async (url) => {
            if (url === 'https://jp-master.unipjsk.com/lyrics/version.json') {
                return { ok: true, status: 200, json: async () => ({ v: 1, songs: { 1: '0123456789abcdef' } }) };
            }
            if (url === 'https://jp-master.unipjsk.com/lyrics/1.0123456789abcdef.json') {
                return { ok: true, status: 200, json: async () => payload };
            }
            return null;
        }
    });

    // Open the detail modal for song 1: lyrics section loads underneath the
    // music info, with legend icon and source attribution.
    app.byId('btn-filter').click();
    const search = app.byId('search-input');
    search.value = 'tell';
    search.dispatch('input');
    app.byId('btn-apply-list-filters').click();
    app.byId('music-list').querySelectorAll('.music-item')[0].click();
    await app.tick();
    const section = app.byId('modal-lyrics-section');
    assert.ok(section);
    assert.equal(section.querySelectorAll('.lyrics-line').length, 2, section.textContent);
    assert.match(section.textContent, /星乃一歌/);
    assert.equal(section.querySelectorAll('.lyrics-legend-icon').length, 1);
    // Legend dot keeps the character base colour (一歌 #33AAEE); lyric text
    // uses a darkened version readable on white (contrast >= 4.5).
    assert.equal(section.querySelector('.lyrics-legend-dot').style.background, '#33AAEE');
    const pieceColor = section.querySelector('.lyrics-piece').style.color;
    assert.match(pieceColor, /^#[0-9a-f]{6}$/);
    assert.notEqual(pieceColor.toLowerCase(), '#33aaee');
    const lum = [1, 3, 5].map((i) => {
        const c = parseInt(pieceColor.slice(i, i + 2), 16) / 255;
        return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
    });
    assert.ok(1.05 / (0.2126 * lum[0] + 0.7152 * lum[1] + 0.0722 * lum[2] + 0.05) >= 4.5,
        pieceColor);
    assert.equal(section.querySelector('.lyrics-source'), null);
    assert.ok(section.querySelector('rt'));

    // Switching the vocal selection re-renders the singer assignment.
    const vocalButtons = app.byId('modal-vocal-selector').querySelectorAll('.vocal-btn');
    vocalButtons[1].click();
    await app.tick();
    assert.match(section.textContent, /初音ミク/);
    assert.equal(app.audio().playCalls, 0); // selection alone never plays

    // Play, then click the second line: it seeks and becomes active.
    app.byId('play-pause-btn').click();
    await app.tick();
    const audio = app.audio();
    assert.ok(audio.playCalls >= 1);
    section.querySelectorAll('.lyrics-line')[1].click();
    await app.tick();
    assert.equal(audio.currentTime, 6);
    assert.ok(section.querySelectorAll('.lyrics-line')[1].classList.contains('active'));

    // Player panel: toggle shows the same song's lyrics for the playing vocal.
    app.byId('btn-close-modal').click();
    app.byId('menu-view-player').click();
    const panel = app.byId('p-lyrics-panel');
    assert.equal(panel.hidden, true);
    app.byId('p-btn-lyrics').click();
    await app.tick();
    assert.equal(panel.hidden, false);
    assert.equal(app.byId('p-btn-lyrics').getAttribute('aria-pressed'), 'true');
    assert.equal(panel.querySelectorAll('.lyrics-line').length, 2);
    assert.match(panel.textContent, /初音ミク/);
    app.byId('p-btn-lyrics').click();
    assert.equal(panel.hidden, true);
});

test('smoke: filter panel scrolls into view only when opened off-screen', async () => {
    const app = await bootApp();
    const panel = app.byId('filter-panel');
    // Panel above the viewport (list scrolled down): opening scrolls to it.
    panel.rect = { top: -600, bottom: -100, left: 0, right: 100, width: 100, height: 500 };
    app.byId('btn-filter').click();
    assert.ok(panel.classList.contains('show'));
    assert.equal(panel.scrollIntoViewCalls.length, 1);
    // Closing never scrolls.
    app.byId('btn-filter').click();
    assert.equal(panel.classList.contains('show'), false);
    assert.equal(panel.scrollIntoViewCalls.length, 1);
    // Opening while already visible does not scroll either.
    panel.rect = { top: 100, bottom: 600, left: 0, right: 100, width: 100, height: 500 };
    app.byId('btn-filter').click();
    assert.ok(panel.classList.contains('show'));
    assert.equal(panel.scrollIntoViewCalls.length, 1);
});

test('smoke: narrow screens get 1/2/3 list columns as the buttons promise', () => {
    const narrow = indexHtml.match(/@media \(max-width: 480px\) \{([\s\S]*?)\n        \}/)[1];
    assert.match(narrow, /\.layout-3 \{ grid-template-columns: repeat\(2, 1fr\)/);
    assert.match(narrow, /\.layout-5 \{ grid-template-columns: repeat\(3, 1fr\)/);
});

test('smoke: home is the initial view with recommendations and entrances', async () => {
    const app = await bootApp();
    assert.notEqual(app.byId('home-view-container').style.display, 'none');
    assert.equal(app.byId('list-view-container').style.display, 'none');
    assert.ok(app.byId('menu-view-home').classList.contains('active'));
    // Recommendations, newest rail, playlist shortcuts and entrances render.
    assert.match(app.byId('home-recommend').textContent, /おすすめ/);
    assert.equal(app.byId('home-new').querySelectorAll('.music-item').length, 5);
    assert.ok(app.byId('home-playlists').querySelectorAll('.home-playlist-card').length >= 1);
    assert.ok(app.byId('home-units').querySelectorAll('.entrance-card').length >= 5);
    assert.ok(app.byId('home-chars').querySelectorAll('.char-entrance').length >= 1);
    // Continue card stays hidden until something is playing/paused.
    assert.equal(app.byId('home-continue-section').hidden, true);

    // A unit entrance opens the library with that filter applied.
    app.byId('home-units').querySelectorAll('.entrance-card')[0].click();
    assert.equal(app.byId('list-view-container').style.display, 'block');
    assert.equal(app.byId('home-view-container').style.display, 'none');
    assert.ok(app.byId('active-filter-chips').querySelectorAll('.active-filter-chip').length >= 1);
    assert.match(app.byId('library-count').textContent, /曲$/);
});

test('smoke: every view switch starts at the top of the page', async () => {
    const app = await bootApp();
    const expectScrollTop = (label) => {
        const last = app.scrollToCalls.at(-1);
        assert.ok(last && last.top === 0, `${label} should scroll to top, got ${JSON.stringify(last)}`);
    };
    // Library and player used to inherit the previous view's scroll
    // position, hiding their heading/search above the viewport.
    app.byId('menu-view-list').click();
    expectScrollTop('library');
    app.byId('menu-view-player').click();
    expectScrollTop('playlists');
    // Playlist selection -> active player and back also start at the top.
    app.byId('playlist-card-grid').querySelectorAll('.primary-btn')[0].click();
    expectScrollTop('active playlist');
    app.byId('playlist-back-btn').click();
    expectScrollTop('playlist selection');
    app.byId('menu-view-settings').click();
    expectScrollTop('settings');
    app.byId('open-speech-details').click();
    expectScrollTop('speech settings');
    app.byId('speech-settings-back').click();
    expectScrollTop('settings (back)');
    app.byId('menu-view-home').click();
    expectScrollTop('home');
});

test('smoke: listening is aggregated locally and can be reset', async () => {
    const app = await bootApp();
    app.byId('menu-view-player').click();
    app.byId('playlist-card-grid').querySelectorAll('.primary-btn')[0].click();
    app.byId('player-music-list').querySelectorAll('.music-item')[0].click();
    await app.tick();
    const audio = app.audio();
    assert.equal(audio.paused, false);
    // FakeAudio duration is 30s, so the threshold is 15s of real listening.
    for (let pos = 0; pos <= 16; pos += 1) {
        audio.currentTime = pos;
        audio.dispatch('timeupdate');
    }
    await app.tick();
    const raw = app.storage.get('sekaiMusicListenStats_v1');
    assert.ok(raw, 'listen stats should be stored');
    const stats = JSON.parse(raw);
    assert.equal(stats.total, 1);
    assert.equal(Object.values(stats.songs)[0].c, 1);

    app.byId('menu-view-settings').click();
    app.byId('reset-listen-stats').click();
    assert.equal(app.storage.has('sekaiMusicListenStats_v1'), false);
});

test('smoke: shell cache version matches versioned asset URLs', () => {
    // A new index.html rendered with the previous release's CSS caused
    // broken home cards; keep the SW cache version, the ?v= asset URLs in
    // index.html and the SW app shell in lockstep, and keep the SW fetch
    // paths that bypass/revalidate the HTTP cache.
    const swJs = fs.readFileSync(path.join(repoDir, 'sw.js'), 'utf8');
    const version = swJs.match(/CACHE_PREFIX\}v(\d+)/)[1];
    for (const asset of ['css/redesign.css', 'js/app-core.js', 'js/playback-engine.js', 'js/lyrics.js', 'js/recommendations.js']) {
        assert.ok(indexHtml.includes(`./${asset}?v=${version}`), `index.html should load ${asset}?v=${version}`);
        assert.ok(swJs.includes(`'./${asset}?v=${version}'`), `sw.js shell should list ${asset}?v=${version}`);
    }
    assert.ok(swJs.includes("cache: 'reload'"), 'SW install must bypass the HTTP cache');
    assert.ok(swJs.includes("cache: 'no-cache'"), 'SW shell fetch must revalidate');
    assert.ok(!swJs.includes("normalizedUrl.search = ''"), 'SW must not strip the asset version');
    assert.ok(indexHtml.includes("updateViaCache: 'none'"), 'sw.js must not come from the HTTP cache');
});

test('smoke: background drift is compositor-only and backdrop blur is chrome-only', () => {
    // Animating background-position repainted the full-screen pastel
    // layer every frame, and backdrop-filter on every card re-blurred
    // it again; together they heated devices while idle. Keep the
    // drift on transform and backdrop-filter on the fixed chrome only.
    const css = fs.readFileSync(path.join(repoDir, 'css/redesign.css'), 'utf8');
    const drift = css.match(/@keyframes pastelDrift \{([^}]*)\}/s);
    assert.ok(drift, 'pastelDrift keyframes should exist');
    assert.ok(drift[1].includes('transform:'), 'pastelDrift should animate transform');
    assert.ok(!drift[1].includes('background-position'), 'pastelDrift must not animate background-position');
    const backdropDecls = css.match(/backdrop-filter:/g) || [];
    assert.ok(backdropDecls.length <= 6,
        `backdrop-filter should stay on fixed chrome only, found ${backdropDecls.length} declarations`);
    assert.ok(!css.includes('blur(50px)'), 'jacket backdrops should not use blur(50px)');
});

test('smoke: update toast stays visible and clear of the mini player', () => {
    // The update notice auto-hid after 8s, leaving an invisible,
    // unpressable reload button; its fixed offset also sat on top of
    // the mini player, and left:50% shrink-to-fit squeezed it into a
    // tall narrow pill on phones.
    const css = fs.readFileSync(path.join(repoDir, 'css/redesign.css'), 'utf8');
    assert.ok(indexHtml.includes('persistentToast'),
        'action toasts should persist until their button is pressed');
    assert.ok(!indexHtml.includes('action ? 8000'),
        'action toasts must not auto-hide');
    assert.ok(css.includes('width: max-content'),
        'toast width should not be capped by the right half of the screen');
    assert.ok(css.includes('body.mini-player-visible .app-toast'),
        'toast should offset itself above the mini player');
    assert.ok(indexHtml.includes("classList.toggle('mini-player-visible'"),
        'mini player visibility should be mirrored on body for the toast offset');
});

test('smoke: recommend crossfade, rounded blur hosts, playlist and lyrics polish', () => {
    const css = fs.readFileSync(path.join(repoDir, 'css/redesign.css'), 'utf8');
    // Recommend slides are pre-rendered and stacked; switching only
    // toggles classes (opacity/translate3d transition). Rebuilding the
    // card DOM per auto-advance caused a one-frame hitch and layout
    // shift below the card.
    assert.ok(indexHtml.includes('recommend-stack'), 'recommend slides should be pre-rendered in a stack');
    assert.ok(indexHtml.includes('recommend-leaving'), 'outgoing recommend card should crossfade');
    assert.ok(indexHtml.includes('recommend-entering'), 'incoming recommend card should crossfade');
    assert.ok(css.includes('.recommend-stack > .recommend-card'),
        'stacked recommend cards should share one grid cell');
    assert.ok(!css.includes('@keyframes recommendEnter'),
        'recommend switch must not rebuild/repaint via keyframe scale animation');
    assert.ok(indexHtml.includes('img.decode()'),
        'recommend jackets should be decoded before the switch frame');
    // Blurred backdrops are clipped to the card radius on every host.
    for (const host of ['.recommend-card', '.continue-card', '.player-main', '.home-hero']) {
        assert.ok(css.includes(host), `${host} should be styled`);
    }
    assert.ok(css.includes('clip-path: inset(0 round 24px)'),
        'blurred backdrop hosts should clip to their rounded corners');
    assert.ok(css.includes('clip-path: inset(0 round 28px)'),
        'player/hero blurred backdrops should clip to their rounded corners');
    // Playlist creation/editing affordances and lyrics mock styling.
    assert.ok(indexHtml.includes('playlist-new-card'), 'dashed new-playlist card should exist');
    assert.ok(indexHtml.includes('has-selection'), 'picker items should highlight selections');
    assert.ok(css.includes('.playlist-picker-item.has-selection'),
        'selected picker items should be highlighted');
    assert.ok(css.includes('.lyrics-line.active'), 'active lyric line should be styled');
    assert.ok(indexHtml.includes('lyrics-sub'), 'lyrics panel should carry the seek hint');
    // Library list rows keep the mock proportions.
    assert.ok(css.includes('.layout-1 .music-art'), 'list rows should size the jacket');
    // Picker: whole-row tap target, selected badge, selected-only filter.
    assert.ok(indexHtml.includes('playlist-picker-selected-only'),
        'picker should offer a selected-only filter');
    assert.ok(indexHtml.includes('selected-badge'),
        'picker rows should badge their selection');
    // Song rows: left-aligned text with a visible jacket/text boundary.
    assert.ok(css.includes('.layout-1 .music-item .info-container'),
        'list rows should separate jacket and text areas');
});

test('smoke: persistent navigation is never made inert', () => {
    // Regression: closeSideMenu() used setOverlayOpen(sideMenu, false),
    // which set inert + aria-hidden on the persistent sidebar/tab bar.
    // openDetail() and Escape route through closeSideMenu(), so after
    // viewing one song every navigation button stopped responding.
    assert.ok(!indexHtml.includes('setOverlayOpen(sideMenu, false)'),
        'closeSideMenu must not treat the persistent nav as an overlay');
    assert.ok(indexHtml.includes("sideMenu.removeAttribute('inert')"),
        'closeSideMenu should clear any stale inert on the nav');
    const css = fs.readFileSync(path.join(repoDir, 'css/redesign.css'), 'utf8');
    assert.ok(css.includes('.modal-overlay:not(.show)'),
        'closed modals should be fully hidden, not just transparent');
    assert.ok(css.includes('.app-toast.show'),
        'toast should let clicks pass through except its button');
});

test('smoke: picker sticky toolbar/footer are opaque over scrolling rows', () => {
    // At rgba(...,0.94) the song titles scrolling under the sticky
    // picker toolbar ghosted through around the count badge, and the
    // sticky footer overlapped the list end. Keep both bars opaque
    // (tinted gradient, no backdrop-filter) with the flex gap covered
    // and tail padding so the last rows clear the footer.
    const css = fs.readFileSync(path.join(repoDir, 'css/redesign.css'), 'utf8');
    const toolbar = css.match(/\.playlist-picker-toolbar \{([^}]*)\}/s)[1];
    const footer = css.match(/\.playlist-picker-footer,\n\.playlist-share-footer \{([^}]*)\}/s)[1];
    assert.ok(!/background:[^;]*rgba\(/.test(toolbar), 'picker toolbar must not be translucent');
    assert.ok(!/background:[^;]*rgba\(/.test(footer), 'picker footer must not be translucent');
    assert.ok(css.includes('box-shadow: 0 14px 0 #f2f7ff'),
        'toolbar should paint over the gap below it');
    assert.ok(css.includes('box-shadow: 0 -14px 0 #f2f7ff'),
        'footer should paint over the gap above it');
    assert.ok(css.includes('.playlist-picker-list {\n    padding-bottom: 28px;'),
        'picker list should keep its tail clear of the sticky footer');
});


test('smoke: picker browse redesign and player-bottom lyrics placement', () => {
    const css = fs.readFileSync(path.join(repoDir, 'css/redesign.css'), 'utf8');
    // Browse by category/unit/character/sort via the shared filter engine.
    for (const id of ['playlist-picker-written-chips', 'playlist-picker-unit-chips',
        'playlist-picker-char-chips', 'playlist-picker-sort-key',
        'playlist-picker-selected-tray', 'playlist-picker-clear-all']) {
        assert.ok(indexHtml.includes(id), `picker should include ${id}`);
    }
    assert.ok(indexHtml.includes('Core.filterAndSortMusics(musics, playlistPickerFilter, filterResultCache)'),
        'picker should reuse the shared filter/sort engine');
    assert.ok(indexHtml.includes('renderPlaylistPickerTray'),
        'selection should stay visible in a tray while browsing');
    // Lyrics panel sits below the player hero beside the playlist
    // (mock player-bottom), tab-switched on mobile.
    assert.ok(indexHtml.includes('class="player-bottom" id="player-bottom"'),
        'player should have a bottom panel row');
    assert.ok(css.includes('.player-bottom {'), 'player-bottom should be a two-column grid');
    assert.ok(css.includes('.player-bottom-tabs'), 'mobile should tab-switch lyrics/playlist');
    const bottomAt = indexHtml.indexOf('id="player-bottom"');
    const lyricsAt = indexHtml.indexOf('id="p-lyrics-panel"');
    const listAt = indexHtml.indexOf('id="player-music-list"');
    assert.ok(bottomAt < lyricsAt && lyricsAt < listAt,
        'lyrics panel should precede the playlist inside player-bottom');
});


test('smoke: full-audit interaction regressions stay fixed', () => {
    const css = fs.readFileSync(path.join(repoDir, 'css/redesign.css'), 'utf8');
    const sw = fs.readFileSync(path.join(repoDir, 'sw.js'), 'utf8');
    // Keyboard seek: input must enter the seeking state.
    assert.ok(indexHtml.includes('options.setSeeking(true);'),
        'seek input should enter seeking state for keyboard operation');
    // Closing lyrics hands the mobile bottom area back to the queue.
    assert.ok(indexHtml.includes("if (!lyricsPanelOpen) {") &&
        indexHtml.includes("setPlayerBottomTab('queue');"),
        'closing lyrics should restore the queue tab');
    // Escape closes an open filter panel.
    assert.ok(indexHtml.includes('const openFilterPanel ='),
        'Escape should close filter panels');
    // Library reset clears the immediately-applied search too.
    assert.ok(indexHtml.includes("filter.active.searchTerm = '';"),
        'reset should clear applied library search');
    // Share import/copy are cancelled by closing the modal.
    assert.ok(indexHtml.includes('playlistShareImportToken++') &&
        indexHtml.includes('importToken !== playlistShareImportToken'),
        'closing share modal should cancel pending import');
    // Save failures are not overwritten by success toasts.
    assert.ok(indexHtml.includes('const saved = savePlaylists();') &&
        indexHtml.includes('if (saved) showToast'),
        'success toasts should depend on save success');
    // Recommendation pause reasons do not overwrite each other.
    assert.ok(indexHtml.includes('recommendPauseReasons') &&
        indexHtml.includes("document.querySelector('.modal-overlay.show')"),
        'carousel pause should be reason-based and modal-aware');
    // Picker keeps original track order across uncheck/recheck.
    assert.ok(indexHtml.includes('playlistPickerInitialOrder'),
        'picker should preserve initial order');
    // Unselected player hero must not operate the playing track.
    assert.ok(indexHtml.includes("el.disabled = !hasPlayerSelection"),
        'transport controls should disable without a selection');
    // Detail modal closes from the backdrop, drag-out does not.
    assert.ok(indexHtml.includes('bindOverlayDismiss') &&
        indexHtml.includes("getElementById('detail-modal'), closeDetailModal"),
        'detail modal should dismiss from backdrop press');
    // Recommendation stack cannot exceed the content column.
    assert.ok(css.includes('grid-template-columns: minmax(0, 1fr);') &&
        css.includes('.recommend-stack {\n    overflow: hidden;'),
        'recommend stack should be width-constrained');
    // SW fetch options are honoured and cache writes cannot fail reads.
    assert.ok(sw.includes('...(options || {})') &&
        sw.includes('.catch(() => {})'),
        'service worker should pass options and tolerate cache failures');
});
