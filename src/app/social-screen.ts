// Social pack catalog screen. The heavy social/wallet modules load only here.

import type { Screen } from '../app/ui.ts';
import { h, megabytes } from '../app/ui.ts';
import type { createSocialCatalog, SocialPack, SocialSnapshot } from '../social/catalog.ts';

type Catalog = ReturnType<typeof createSocialCatalog>;

function accessLabel(pack: SocialPack): string {
  if (pack.importState === 'done') return 'Imported';
  if (pack.importState === 'error') return 'Failed';
  if (pack.importState === 'downloading' || pack.importState === 'importing') return pack.progress ?? 'Working…';
  if (pack.access === 'sample') return 'Sample';
  if (pack.access === 'open') return 'Available';
  if (pack.access === 'error') return 'Could not check your wallet';
  return 'Locked';
}

export function socialScreen(onClose: () => void, onImported: (added: number) => void, targetEntityKey?: string): Screen {
  const root = h('div', { class: 'screen social' });
  let catalog: Catalog | undefined;
  let snapshot: SocialSnapshot = { packs: [], loading: true };
  let closed = false;
  let targetScrolled = false;
  const targetKey = targetEntityKey?.toLowerCase();

  const header = h('div', { class: 'social-head' });
  const list = h('div', { class: 'social-list' });
  const status = h('p', { class: 'notice', role: 'status' });

  function render(): void {
    // Preserve keyboard focus across rebuilds: progress emits re-render
    // several times a second during downloads, and replacing the focused
    // button would drop focus to <body> every time.
    const activeEl = document.activeElement;
    const focusIdx =
      activeEl instanceof HTMLButtonElement && root.contains(activeEl)
        ? [...root.querySelectorAll('button')].indexOf(activeEl)
        : -1;
    const hadTargetScrolled = targetScrolled;
    const wallet = snapshot.walletAddress ? `${snapshot.walletAddress.slice(0, 6)}…${snapshot.walletAddress.slice(-4)}` : 'Not connected';
    header.replaceChildren(
      h('button', { class: 'ghost', onclick: onClose }, '← Songs'),
      h('strong', {}, 'Shared song packs'),
      h('span', { class: 'wallet' }, wallet),
      snapshot.walletAddress ? h('button', { class: 'ghost', onclick: () => void catalog?.disconnect() }, 'Disconnect') : h('button', { class: 'primary', onclick: () => void catalog?.connect() }, 'Connect wallet'),
      h('button', { class: 'ghost', disabled: snapshot.loading, onclick: () => void catalog?.refresh() }, snapshot.loading ? 'Loading…' : 'Refresh'),
    );
    const rows: HTMLElement[] = [];
    if (snapshot.error) rows.push(h('p', { class: 'notice error' }, `Could not load packs: ${snapshot.error}`));
    if (snapshot.walletError) rows.push(h('p', { class: 'notice error' }, `Wallet problem: ${snapshot.walletError}`));
    if (snapshot.packs.length === 0 && !snapshot.loading) rows.push(h('p', { class: 'notice' }, 'No shared packs found yet. Song packs people share on this desktop will appear here.'));
    const targetPack = targetKey ? snapshot.packs.find((p) => p.id.toLowerCase() === targetKey) : undefined;
    if (targetKey) {
      status.textContent = snapshot.loading && !targetPack
        ? 'Finding that pack…'
        : targetPack
          ? `Opened from My Files: ${targetPack.title}${targetPack.access === 'sample' || targetPack.access === 'open' ? ' — Download adds its songs.' : targetPack.access === 'locked' ? ' — it is locked until its folder is unlocked.' : '.'}`
          : snapshot.loading
            ? 'Finding that pack…'
            : 'That pack is not in the shared catalog right now.';
    }
    for (const pack of snapshot.packs) {
      const canDownload = pack.access === 'sample' || pack.access === 'open';
      const busy = pack.importState === 'downloading' || pack.importState === 'importing';
      const isTarget = targetKey !== undefined && pack.id.toLowerCase() === targetKey;
      rows.push(
        h('article', { class: `pack-card access-${pack.access}${busy ? ' busy' : ''}${isTarget ? ' pack-target' : ''}`, 'data-pack-id': pack.id },
          h('div', { class: 'pack-main' },
            h('div', { class: 'pack-title' }, pack.title, pack.sample ? h('span', { class: 'badge sample' }, 'sample') : null),
            h('div', { class: 'pack-meta' }, pack.album ?? pack.media.name ?? 'StepMania pack', pack.media.size ? ` · ${megabytes(pack.media.size)}` : '', pack.songs.length ? ` · ${pack.songs.length} song${pack.songs.length === 1 ? '' : 's'}` : ''),
            pack.songs.length ? h('div', { class: 'pack-songs' }, pack.songs.slice(0, 6).map((song) => h('span', {}, `${song.artist} — ${song.title}`)).flatMap((el, i) => (i === 0 ? [el] : [', ', el]))) : null,
            h('div', { class: `pack-state ${pack.importState ?? ''}` }, accessLabel(pack)),
          ),
          canDownload || busy ? h('button', { class: 'primary', disabled: busy || !canDownload, onclick: () => void catalog?.download(pack.id, (added) => { if (added > 0) onImported(added); }) }, busy ? 'Working…' : pack.importState === 'done' ? 'Import again' : 'Download') : null,
        ),
      );
    }
    list.replaceChildren(...rows);
    if (targetKey && !targetScrolled && targetPack) {
      targetScrolled = true;
      const card = rows.find((r) => r.dataset.packId?.toLowerCase() === targetKey);
      card?.scrollIntoView({ block: 'center' });
      card?.querySelector<HTMLButtonElement>('button.primary:not(:disabled)')?.focus({ preventScroll: true });
    }
    // Restore the pre-rebuild focus (unless the deep-link target just took it).
    if (focusIdx >= 0 && hadTargetScrolled) {
      const next = root.querySelectorAll('button')[focusIdx];
      if (next instanceof HTMLButtonElement && !next.disabled) next.focus({ preventScroll: true });
    }
  }

  void import('../social/catalog.ts').then(({ createSocialCatalog }) => {
    if (closed) return;
    catalog = createSocialCatalog((next) => {
      snapshot = next;
      if (!closed) render();
    });
    void catalog.refresh();
  });

  root.append(header, status, list);
  render();
  return {
    root,
    title: 'FeetOnFire — Shared Packs',
    close() {
      closed = true;
    },
  };
}
