// The game's page: the song list, importing, and moving between screens.

import { decodeAudioFile } from '../audio/decode.ts';
import { AudioEngine } from '../audio/engine.ts';
import type { DecodedAudio } from '../audio/pcm.ts';
import { InputRouter } from '../game/input.ts';
import type { App } from './context.ts';
import { DIFFICULTY_ORDER, matches, type ChartRecord, type SongRecord } from './library.ts';
import { playScreen } from './play.ts';
import { settingsScreen } from './settings-screen.ts';
import { socialScreen } from './social-screen.ts';
import { menuSounds, mineSound, SFX } from './sounds.ts';
import { bestScores, deleteSong, listSongs, loadSettings, saveSettings, songFile, type ScoreRecord } from './store.ts';
import { demoSeeded, seedDemo } from './demo.ts';
import { importPicked, importStatus, onPicked, quiet as quietImport, say as sayImport, setAfterImport } from './import-ui.ts';
import { droppedFiles, h, megabytes, type Screen } from './ui.ts';

const host = document.getElementById('app')!;
let current: Screen | null = null;
let engine: AudioEngine | null = null;
let enginePromise: Promise<AudioEngine> | null = null;

// What the song list remembers between visits to it — persisted so an
// iframe remount (desktop session restore) reopens the same library view.
const LIBRARY_STATE_KEY = 'dance.library.v1';
interface LibraryState {
  query: string;
  selectedId: string | null;
  selectedChartKey: string | null;
  scrollTop: number;
}
function loadLibraryState(): LibraryState {
  const fallback: LibraryState = { query: '', selectedId: null, selectedChartKey: null, scrollTop: 0 };
  try {
    const raw = JSON.parse(localStorage.getItem(LIBRARY_STATE_KEY) ?? 'null') as Partial<LibraryState> | null;
    if (!raw || typeof raw !== 'object') return fallback;
    return {
      query: typeof raw.query === 'string' ? raw.query.slice(0, 200) : fallback.query,
      selectedId: typeof raw.selectedId === 'string' ? raw.selectedId : null,
      selectedChartKey: typeof raw.selectedChartKey === 'string' ? raw.selectedChartKey : null,
      scrollTop: typeof raw.scrollTop === 'number' && Number.isFinite(raw.scrollTop) && raw.scrollTop > 0 ? raw.scrollTop : 0,
    };
  } catch {
    return fallback;
  }
}
const savedLibrary = loadLibraryState();
let songs: SongRecord[] = [];
let selectedId: string | null = savedLibrary.selectedId;
let selectedChartKey: string | null = savedLibrary.selectedChartKey;
let query = savedLibrary.query;
let libraryScrollTop = savedLibrary.scrollTop;
let libraryStateTimer: number | undefined;
function writeLibraryState(): void {
  try {
    localStorage.setItem(
      LIBRARY_STATE_KEY,
      JSON.stringify({ query, selectedId, selectedChartKey, scrollTop: libraryScrollTop }),
    );
  } catch {
    // storage unavailable: memory-only for this visit
  }
}
function saveLibraryState(): void {
  window.clearTimeout(libraryStateTimer);
  libraryStateTimer = window.setTimeout(writeLibraryState, 300);
}
window.addEventListener('pagehide', () => {
  window.clearTimeout(libraryStateTimer);
  writeLibraryState();
});
/** Two-step remove arm (native confirm() is blocked in the desktop sandbox). */
let removeArmedId: string | null = null;
let removeArmTimer: number | undefined;

let musicQueue: Promise<unknown> = Promise.resolve();
/** The music last decoded for a preview: going back and forth between two songs is common. */
let previewCache: { id: string; audio: DecodedAudio } | null = null;

const settings = loadSettings();
const app: App = {
  settings,
  input: new InputRouter(settings.bindings),
  get engine() {
    return engine;
  },
  get audioAsked() {
    return enginePromise !== null;
  },
  audio() {
    enginePromise ??= AudioEngine.create().then(async (created) => {
      await created.loadSound(SFX.mine, mineSound(created.sampleRate));
      for (const [id, sound] of menuSounds(created.sampleRate)) await created.loadSound(id, sound);
      created.setMusicGain(settings.musicVolume);
      return (engine = created);
    });
    return enginePromise.then(async (e) => {
      await e.resume();
      return e;
    });
  },
  exclusive(task) {
    const run = musicQueue.then(task, task);
    musicQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  },
  sfx(name) {
    engine?.playSound(SFX[name]);
  },
  show(screen) {
    current?.close?.();
    current = screen;
    host.replaceChildren(screen.root);
    document.title = screen.title ?? 'FeetOnFire — Dance Game';
    // Land keyboard focus on the screen's main action instead of losing it to <body>.
    screen.root.querySelector<HTMLButtonElement>('button.primary:not(:disabled)')?.focus();
  },
  home() {
    app.show(libraryScreen());
  },
  saveSettings() {
    saveSettings(app.settings);
  },
};

// The song list and Settings share importing: the pickers live for the whole visit, and the
// status line is shown by whichever screen currently has it. `say`/`quiet` keep the library's
// notice for its own messages, and pass them on to the shared status line.
const status = importStatus;

/** The library screen's repaint, while it is the one on screen. */
let redraw: (() => void) | null = null;

function say(text: string): void {
  sayImport(text);
}

function quiet(): void {
  quietImport();
}

onPicked((files) => void importPicked(files));
setAfterImport((firstAddedId) => {
  void listSongs().then((loaded) => {
    songs = loaded;
    if (firstAddedId) selectedId = firstAddedId;
    // Repaint the song list if it is up; if the import came from Settings, stay there and
    // let the next visit to the song list load the new songs.
    redraw?.();
  });
});

function hint(key: string, what: string): HTMLElement {
  return h('span', {}, h('kbd', {}, key), what);
}

/** The first screen: a key or click here is also what lets the browser start audio. */
function titleScreen(): Screen {
  const go = (): void => {
    void app.audio().then(() => app.sfx('confirm'));
    app.home();
  };
  const root = h('div', { class: 'screen title', onclick: go }, h('div', { class: 'logo' }, 'Dance Game'), h('p', { class: 'tagline' }, 'Arrow-key dance game'), h('p', { class: 'press' }, 'Press Enter or click'));
  return {
    root,
    onKey(e) {
      if (e.key !== 'Enter' && e.key !== ' ') return false;
      go();
      return true;
    },
  };
}

function playable(song: SongRecord): ChartRecord[] {
  return song.charts.filter((c) => c.playable).sort((a, b) => DIFFICULTY_ORDER.indexOf(a.difficulty) - DIFFICULTY_ORDER.indexOf(b.difficulty) || a.meter - b.meter);
}

function libraryScreen(): Screen {
  const list = h('div', { class: 'song-list', role: 'listbox', tabindex: 0, 'aria-label': 'Songs' });
  const detail = h('div', { class: 'detail' });
  const search = h('input', { type: 'search', placeholder: 'Search songs', value: query, 'aria-label': 'Search songs' });
  const backdrop = h('div', { class: 'backdrop' });
  let bannerUrl: string | null = null;
  let backdropUrl: string | null = null;
  let closed = false;

  // The selected song's sample plays after a moment's rest on it, and loops.
  let previewToken = 0;
  let previewTimer = 0;
  let previewing = false;
  const stopPreview = (): void => {
    previewToken++;
    window.clearTimeout(previewTimer);
    if (previewing) app.engine?.stopMusic(0.25);
    previewing = false;
  };
  const schedulePreview = (song: SongRecord | null): void => {
    stopPreview();
    // Only once something has asked for audio (the title screen's key press): a preview must
    // not be what creates it, as the browser would refuse.
    if (!song || !song.music || !app.audioAsked) return;
    const token = previewToken;
    const live = (): boolean => token === previewToken && !closed;
    previewTimer = window.setTimeout(() => {
      void app.exclusive(async () => {
        if (!live()) return;
        let audio = previewCache?.id === song.id ? previewCache.audio : null;
        if (!audio) {
          const file = await songFile(song, song.music);
          if (!file || !live()) return;
          audio = await decodeAudioFile(new Uint8Array(await file.arrayBuffer()), file.name);
          previewCache = { id: song.id, audio };
        }
        const audioEngine = await app.audio();
        if (!live()) return;
        const info = await audioEngine.loadMusic(audio);
        if (!live()) return;
        const length = song.sampleLength && song.sampleLength > 1 ? song.sampleLength : 12;
        const start = Math.max(0, Math.min(song.sampleStart && song.sampleStart > 0 ? song.sampleStart : info.seconds * 0.3, info.seconds - length));
        const loop = (): void => {
          if (!live()) return;
          audioEngine.playMusic({ fromSeconds: start, delaySeconds: 0.05, gain: 0.7 });
          previewing = true;
          previewTimer = window.setTimeout(() => {
            if (!live()) return;
            audioEngine.stopMusic(1);
            previewTimer = window.setTimeout(loop, 1300);
          }, Math.max(1, length - 1) * 1000);
        };
        loop();
      }).catch(() => undefined);
    }, 450);
  };

  const visible = (): SongRecord[] => songs.filter((song) => playable(song).length > 0 && matches(song, query));
  const selected = (): SongRecord | null => songs.find((s) => s.id === selectedId) ?? null;

  search.addEventListener('input', () => {
    query = search.value;
    saveLibraryState();
    render();
  });

  function renderList(): void {
    const shown = visible();
    if (!shown.some((s) => s.id === selectedId)) selectedId = shown[0]?.id ?? null;
    const rows: HTMLElement[] = [];
    if (shown.length === 0 && query) {
      // A zero-match search otherwise renders a silently blank list.
      rows.push(h('div', { class: 'pack' }, `No songs match “${query}”.`));
    }
    let pack: string | null = null;
    for (const song of shown) {
      if (song.pack !== pack) {
        pack = song.pack;
        rows.push(h('div', { class: 'pack' }, pack || 'Songs'));
      }
      const levels = playable(song);
      rows.push(
        h(
          'div',
          {
            class: `song${song.id === selectedId ? ' selected' : ''}`,
            role: 'option',
            'aria-selected': song.id === selectedId,
            'aria-label': `${song.title} by ${song.artist} (${levels.map((c) => `${c.difficulty} ${c.meter}`).join(', ')})`,
            id: `songopt-${song.id}`,
            'data-id': song.id,
            onclick: () => select(song.id),
            ondblclick: () => void start(),
          },
          h('span', { class: 'song-title' }, song.title, song.subtitle ? h('span', { class: 'song-sub' }, ` ${song.subtitle}`) : null),
          h('span', { class: 'song-artist' }, song.artist),
          h('span', { class: 'song-levels' }, levels.map((c) => h('span', { class: `level d-${c.difficulty.toLowerCase()}` }, String(c.meter)))),
        ),
      );
    }
    list.replaceChildren(...rows);
    // The listbox container keeps focus (tabindex=0); activedescendant tells
    // AT which option the arrow keys have selected (announced on change).
    list.setAttribute('aria-activedescendant', selectedId ? `songopt-${selectedId}` : '');
    list.querySelector('.selected')?.scrollIntoView({ block: 'nearest' });
  }

  async function renderDetail(): Promise<void> {
    const hadDetailFocus = detail.contains(document.activeElement);
    const song = selected();
    if (bannerUrl) URL.revokeObjectURL(bannerUrl);
    bannerUrl = null;
    if (!song) {
      detail.replaceChildren();
      backdrop.classList.remove('shown');
      return;
    }
    const levels = playable(song);
    if (!levels.some((c) => c.key === selectedChartKey)) {
      // Stay on the difficulty last played when the song has it.
      selectedChartKey = (levels.find((c) => c.difficulty === selectedChartKey?.split('/')[1]) ?? levels[Math.min(1, levels.length - 1)])?.key ?? null;
    }
    const [scores, picture, wide] = await Promise.all([
      bestScores(song.id).catch(() => new Map<string, ScoreRecord>()),
      songFile(song, song.banner || song.background),
      songFile(song, song.background || song.banner),
    ]);
    if (closed || selected() !== song) return;
    if (picture) bannerUrl = URL.createObjectURL(picture);
    // The song's picture, out of focus, behind the whole screen.
    if (backdropUrl) URL.revokeObjectURL(backdropUrl);
    backdropUrl = wide ? URL.createObjectURL(wide) : null;
    backdrop.style.backgroundImage = backdropUrl ? `url("${backdropUrl}")` : '';
    backdrop.classList.toggle('shown', backdropUrl !== null);
    const bpm = song.bpmMin === song.bpmMax ? `${song.bpmMax} BPM` : `${song.bpmMin}–${song.bpmMax} BPM`;
    detail.replaceChildren(
      bannerUrl ? h('img', { class: 'banner', src: bannerUrl, alt: '' }) : h('div', { class: 'banner banner-none', 'aria-hidden': 'true' }, song.title),
      h('h2', {}, song.title, song.subtitle ? h('span', { class: 'song-sub' }, ` ${song.subtitle}`) : null),
      h('p', { class: 'sub' }, [song.artist, bpm, song.music ? null : 'no music'].filter(Boolean).join(' · ')),
      h(
        'div',
        { class: 'charts', role: 'radiogroup', 'aria-label': 'Difficulty' },
        levels.map((c) => {
          const best = scores.get(c.key);
          return h(
            'button',
            {
              class: `chart d-${c.difficulty.toLowerCase()}${c.key === selectedChartKey ? ' selected' : ''}`,
              role: 'radio',
              'aria-checked': c.key === selectedChartKey,
              'aria-label': `${c.difficulty}, level ${c.meter}${best ? `, ${best.failed ? 'failed' : `best ${best.grade} ${best.percent.toFixed(2)}%`}` : ', not played'}`,
              onclick: () => {
                selectedChartKey = c.key;
                saveLibraryState();
                void renderDetail();
              },
            },
            h('span', { class: 'chart-name' }, c.difficulty),
            h('span', { class: 'chart-meter' }, String(c.meter)),
            h('span', { class: 'chart-best' }, best ? (best.failed ? 'Failed' : `${best.grade} ${best.percent.toFixed(2)}%`) : '—'),
          );
        }),
      ),
      h(
        'div',
        { class: 'actions' },
        h('button', { class: 'primary play', onclick: () => void start() }, app.settings.autoplay ? 'Watch (autoplay)' : 'Play'),
        h(
          'button',
          {
            class: 'quiet',
            onclick: async () => {
              // Two-step confirm: native confirm() is blocked inside the
              // desktop's sandboxed iframe (no allow-modals), so it must
              // never gate destructive actions here.
              if (removeArmedId !== song.id) {
                removeArmedId = song.id;
                window.clearTimeout(removeArmTimer);
                removeArmTimer = window.setTimeout(() => {
                  removeArmedId = null;
                  if (selected()?.id === song.id) void renderDetail();
                }, 4000);
                void renderDetail();
                return;
              }
              removeArmedId = null;
              window.clearTimeout(removeArmTimer);
              await deleteSong(song);
              songs = await listSongs();
              say(`Removed ${song.title}.`);
              render();
              list.focus();
            },
          },
          removeArmedId === song.id ? 'Really remove?' : 'Remove',
        ),
      ),
      h('p', { class: 'note' }, `${app.settings.speed}${app.settings.reverse ? ', reverse' : ''}${app.settings.failOff ? ', fail off' : ''} · offset ${app.settings.globalOffsetMs} ms · ${megabytes(song.bytes)}`),
    );
    // The detail pane rebuilds from scratch; if focus lived here (e.g. on a
    // difficulty radio), land it on the selected chart instead of <body>.
    if (hadDetailFocus) {
      detail.querySelector<HTMLButtonElement>('.chart.selected')?.focus({ preventScroll: true });
    }
  }

  function select(id: string): void {
    if (id !== selectedId) app.sfx('move');
    selectedId = id;
    saveLibraryState();
    renderList();
    void renderDetail();
    schedulePreview(selected());
    const song = selected();
    document.title = song ? `${song.title} — FeetOnFire` : 'FeetOnFire — Song Library';
  }

  async function start(): Promise<void> {
    const song = selected();
    const chart = song && playable(song).find((c) => c.key === selectedChartKey);
    if (!song || !chart) return;
    void app.audio(); // within the click or key press, so that the browser lets audio start
    stopPreview();
    app.sfx('confirm');
    app.show(await playScreen(app, song, chart));
  }

  function openSocial(): void {
    app.show(
      socialScreen(
        () => app.show(libraryScreen()),
        (added) => {
          void listSongs().then((loaded) => {
            songs = loaded;
            say(`${added} song${added === 1 ? '' : 's'} imported from shared packs.`);
            render();
          });
        },
      ),
    );
  }

  const importButtons = [h('button', { class: 'primary', onclick: openSocial }, 'Shared packs')];
  const empty = h(
    'div',
    { class: 'empty' },
    h('h2', {}, 'No songs yet'),
    h('p', {}, 'Browse shared packs, add folders in Settings, or drop files anywhere here. Songs stay in this browser only.'),
    h('div', { class: 'actions' }, h('button', { class: 'primary', onclick: openSocial }, 'Browse shared packs'), h('button', { onclick: () => app.show(settingsScreen(app)) }, 'Add songs in Settings…')),
  );
  const body = h('div', { class: 'library-body' }, list, detail);

  // Scroll position survives trips to gameplay/settings and back.
  list.addEventListener('scroll', () => {
    libraryScrollTop = list.scrollTop;
    saveLibraryState();
  }, { passive: true });
  let scrollRestored = false;

  function render(): void {
    redraw = render;
    const any = songs.some((s) => playable(s).length > 0);
    body.hidden = !any;
    empty.hidden = any;
    search.hidden = !any;
    renderList();
    void renderDetail();
    if (!scrollRestored && any && libraryScrollTop > 0) {
      scrollRestored = true;
      requestAnimationFrame(() => {
        list.scrollTop = libraryScrollTop;
      });
    }
  }

  const root = h(
    'div',
    { class: 'screen library' },
    backdrop,
    h('header', { class: 'bar' }, h('span', { class: 'wordmark' }, 'Dance Game'), search, h('span', { class: 'spacer' }), importButtons, h('button', { onclick: () => app.show(settingsScreen(app)) }, 'Settings'), ...(window.parent === window
      // Standalone only: embedded, the desktop chrome already surrounds the game.
      ? [h('a', { class: 'bar-link', href: 'https://web3-desktop.pinme.dev/?app=feetonfire', target: '_blank', rel: 'noopener noreferrer', title: 'Open inside Desktop 98 — shared song packs and unlocks' }, 'Desktop 98 ↗')]
      : [])),
    status,
    empty,
    body,
    h('footer', { class: 'hints' }, hint('↑↓', 'Song'), hint('←→', 'Difficulty'), hint('Enter', 'Play'), hint('/', 'Search'), hint('Esc', 'Pause in game')),
  );

  // Hidden (minimized desktop window / background tab) or focus moved to
  // another desktop window: stop the preview loop instead of playing music
  // nobody selected to hear right now.
  const onVisibility = (): void => {
    if (document.visibilityState === 'hidden') stopPreview();
  };
  document.addEventListener('visibilitychange', onVisibility);
  const onBlur = (): void => stopPreview();
  window.addEventListener('blur', onBlur);

  root.addEventListener('dragover', (e) => {
    e.preventDefault();
    root.classList.add('dropping');
  });
  root.addEventListener('dragleave', () => root.classList.remove('dropping'));
  root.addEventListener('drop', (e) => {
    e.preventDefault();
    root.classList.remove('dropping');
    if (e.dataTransfer) void droppedFiles(e.dataTransfer).then((files) => void importPicked(files));
  });

  render();
  void listSongs().then(async (loaded) => {
    // A first visit starts with the bundled song, like StepMania's out-of-the-box song.
    if (loaded.length === 0 && !demoSeeded()) {
      say('Loading the demo song…');
      try {
        await seedDemo();
        loaded = await listSongs();
        quiet();
      } catch {
        // The demo could not be loaded: the empty library still offers import and social packs.
      }
    }
    songs = loaded;
    if (closed) return;
    render();
    schedulePreview(selected());
  });

  return {
    root,
    title: 'FeetOnFire — Song Library',
    onKey(e) {
      if (document.activeElement === search && e.key !== 'ArrowDown' && e.key !== 'ArrowUp' && e.key !== 'Enter') return false;
      const shown = visible();
      const at = shown.findIndex((s) => s.id === selectedId);
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        const next = shown[Math.min(shown.length - 1, Math.max(0, at + (e.key === 'ArrowDown' ? 1 : -1)))];
        if (next) select(next.id);
        return true;
      }
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        const song = selected();
        if (!song) return false;
        const levels = playable(song);
        const i = levels.findIndex((c) => c.key === selectedChartKey);
        const next = levels[Math.min(levels.length - 1, Math.max(0, i + (e.key === 'ArrowRight' ? 1 : -1)))];
        if (next && next.key !== selectedChartKey) {
          app.sfx('move');
          selectedChartKey = next.key;
          saveLibraryState();
          void renderDetail();
        }
        return true;
      }
      if (e.key === 'Enter' && !(document.activeElement instanceof HTMLButtonElement)) {
        void start();
        return true;
      }
      if (e.key === '/' && document.activeElement !== search) {
        search.focus();
        return true;
      }
      return false;
    },
    close() {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('blur', onBlur);
      stopPreview();
      closed = true;
      redraw = null;
      if (bannerUrl) URL.revokeObjectURL(bannerUrl);
      if (backdropUrl) URL.revokeObjectURL(backdropUrl);
    },
  };
}

window.addEventListener('keydown', (e) => {
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  if (current?.onKey?.(e)) e.preventDefault();
});

// Paste-to-import: a copied song/zip file imports from anywhere in the game
// (same path as picker/drop). Text pastes into fields still win when the
// clipboard carries plain text targeted at a text field.
window.addEventListener('paste', (e) => {
  const f = e.clipboardData?.files?.[0];
  if (!f) return;
  const t = e.target as HTMLElement | null;
  const typingText =
    t instanceof HTMLTextAreaElement ||
    t?.isContentEditable === true ||
    (t instanceof HTMLInputElement && t.type !== 'range' && t.type !== 'checkbox' && t.type !== 'file');
  if (typingText && e.clipboardData?.getData('text/plain')) return;
  e.preventDefault();
  void importPicked([{ path: f.name, file: f }]);
});

function showCrashFallback(err: unknown): void {
  // Show only when nothing real is on screen yet — the static boot splash
  // doesn't count (it would otherwise strand a boot crash on "Loading…").
  if (host.childElementCount > 0 && !host.querySelector(':scope > #boot-splash')) return;
  document.title = 'FeetOnFire — something went wrong';
  const box = document.createElement('div');
  box.style.cssText = 'padding:24px;font-family:Tahoma,sans-serif;font-size:13px';
  const title = document.createElement('h2');
  title.style.fontSize = '16px';
  title.textContent = 'Something went wrong opening the dance game.';
  const body = document.createElement('p');
  body.textContent = 'Reloading usually fixes it — your songs and settings are saved in this browser and will not be lost.';
  const detail = document.createElement('details');
  const detailSummary = document.createElement('summary');
  detailSummary.textContent = 'Details';
  const detailText = document.createElement('p');
  detailText.style.cssText = 'font-family:monospace;font-size:11px;word-break:break-word';
  detailText.textContent = err instanceof Error ? err.message : String(err);
  detail.append(detailSummary, detailText);
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.textContent = 'Reload';
  btn.addEventListener('click', () => window.location.reload());
  box.append(title, body, detail, btn);
  host.replaceChildren(box);
}

/** Open the shared-packs catalog aimed at one pack (Desktop 98 deep link). */
function openSocialPack(entityKey: string): void {
  app.show(
    socialScreen(
      () => app.show(libraryScreen()),
      (added) => {
        void listSongs().then((loaded) => {
          songs = loaded;
          app.show(libraryScreen());
          if (added > 0) say(`${added} song${added === 1 ? '' : 's'} imported from shared packs.`);
        });
      },
      entityKey,
    ),
  );
}

try {
  app.input.start();
  void app.input.openKnownHid();
  // Cold deep link from Desktop 98 ("open this pack in Dance Game"): the
  // pack id is its Arkiv entity key, carried as ?entityKey= in our URL.
  const bootParams = new URLSearchParams(window.location.search);
  const bootEntityKey = bootParams.get('entityKey');
  if (bootEntityKey && /^0x[0-9a-fA-F]{64}$/.test(bootEntityKey)) {
    bootParams.delete('entityKey');
    bootParams.delete('gateKey');
    const rest = bootParams.toString();
    window.history.replaceState(null, '', `${window.location.pathname}${rest ? `?${rest}` : ''}${window.location.hash}`);
    openSocialPack(bootEntityKey.toLowerCase());
  } else {
    app.show(titleScreen());
  }
  // Warm deep links while the game is already open arrive over the bridge.
  void import('../social/os-bridge.ts')
    .then(({ registerHavenOsBridge }) => {
      const bridge = registerHavenOsBridge({ appId: 'feetonfire' });
      bridge?.onEvent('openEntity', (data) => {
        const d = data as { entityKey?: unknown } | null;
        const entityKey = typeof d?.entityKey === 'string' ? d.entityKey : null;
        if (entityKey && /^0x[0-9a-fA-F]{64}$/.test(entityKey)) openSocialPack(entityKey.toLowerCase());
      });
    })
    .catch(() => undefined);
} catch (err) {
  showCrashFallback(err);
}
window.addEventListener('error', (e) => showCrashFallback(e.error ?? e.message));

// For the end-to-end test.
(window as unknown as { __app: unknown }).__app = {
  app,
  get songs() {
    return songs;
  },
  get screen() {
    return current?.root.className ?? '';
  },
};
