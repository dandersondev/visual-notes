import type { Card, GroupCard } from './file-types';
import type { FreeformRenderer } from './freeform-view';
import { parseYouTubeId } from './thumbnail-utils';
import { toggleYouTubePlayback } from './freeform-view-cards-media';
import { BackgroundCard, isBackground, isFixed } from './background-style';
import { GROUP_DEFAULT_H, GROUP_DEFAULT_W, TILE_DEFAULT_H, TILE_DEFAULT_W, openExternalUrl } from './freeform-view-shared';

export const lockLabels = {
  unlocked: 'Unlocked',
  background: 'Lock background',
  layout: 'Lock layout',
  everything: 'Lock everything',
};
export type LockMode = keyof typeof lockLabels;

export function lockMode(card: BackgroundCard): LockMode {
  if (!isFixed(card)) return 'unlocked';
  return card.backdrop.lock ?? 'background';
}

export function containsCard(group: GroupCard, card: Card): boolean {
  if (card.id === group.id) return false;
  const left = group.x ?? 0, top = group.y ?? 0;
  const right = left + (group.w ?? GROUP_DEFAULT_W), bottom = top + (group.h ?? GROUP_DEFAULT_H);
  const x = card.x ?? 0, y = card.y ?? 0;
  if (card.kind === 'group') {
    if (!group.backdrop || (isBackground(card) && (card.z ?? 0) <= (group.z ?? 0))) return false;
    return x >= left && y >= top && x + (card.w ?? GROUP_DEFAULT_W) <= right && y + (card.h ?? GROUP_DEFAULT_H) <= bottom;
  }
  const cx = x + (card.w ?? TILE_DEFAULT_W) / 2, cy = y + (card.h ?? TILE_DEFAULT_H) / 2;
  return cx >= left && cx <= right && cy >= top && cy <= bottom;
}

// Evaluate membership at the start of each interaction. This leaves individual
// container locks intact and follows geometry after undo, paste and remote edits.
export function backgroundLocks(cards: Card[]) {
  const parents = cards.filter(isBackground).filter(c => isFixed(c) && c.backdrop.lock)
    .sort((a, b) => Number(b.backdrop.lock === 'everything') - Number(a.backdrop.lock === 'everything')
      || (a.z ?? 0) - (b.z ?? 0));
  const parent = (card: Card) => parents.find(bg => containsCard(bg, card));
  const readOnly = (card: Card) => (isBackground(card) && lockMode(card) === 'everything')
    || parent(card)?.backdrop.lock === 'everything';
  const fixed = (card: Card) => isFixed(card) || !!parent(card);
  const protectedCard = (card: Card) => isFixed(card) || readOnly(card);
  return { parent, fixed, readOnly, protectedCard, active: parents.length > 0 };
}

export function refreshLockHandles(view: FreeformRenderer): void {
  const locks = backgroundLocks(view.board.cards);
  for (const card of view.board.cards) {
    view.cardEls.get(card.id)?.toggleClass('vn-locked-position', !!locks.parent(card));
  }
}

// Card-specific editors often stop propagation themselves. Intercept edits
// before they reach a checkbox, drag handle, title or inline editor.
export function bindBackgroundLocks(view: FreeformRenderer): void {
  refreshLockHandles(view);
  const guard = (event: Event) => {
    const target = event.target as HTMLElement;
    const el = target.closest<HTMLElement>('.visual-notes-freeform-card');
    if (!el) return;
    const card = view.board.cards.find(c => c.id === el.dataset.id);
    if (!card || !backgroundLocks(view.board.cards).readOnly(card)) return;
    if (event.type === 'pointerdown' && (view.penModeActive || (isBackground(card) && view.pendingTool))) return;
    if (event.type === 'keydown' && (event as KeyboardEvent).key === 'Tab') return;
    if (target.closest('.vn-initial-text, a[href], audio, video, .visual-notes-video-controls, .visual-notes-video-fallback-btn, '
      + '.visual-notes-card-nested-pill, .visual-notes-bookmark-youtube-controls-btn, .vn-open-note')) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (event.type === 'focus' || event.type === 'pointerdown' || event.type === 'contextmenu') {
      view.outer.focus({ preventScroll: true });
      view.selection.select(card.id);
      view.refreshSelectionVisuals();
      if (event.type === 'contextmenu') {
        const menu = view.newMenu();
        view.populateCardMenu(menu, el, card);
        menu.showAtMouseEvent(event as MouseEvent);
      }
    }
    const child = target.closest<HTMLElement>('.visual-notes-column-child');
    const item = card.kind === 'column' && child ? card.children.find(c => c.id === child.dataset.childId) : card;
    if (event.type === 'click' && target.closest('.visual-notes-bookmark-youtube-overlay')) toggleYouTubePlayback(child ?? el);
    if (event.type !== 'dblclick' || !item) return;
    switch (item.kind) {
      case 'tile': void view.activateTile(item); break;
      case 'note-link': void view.activateNoteLink(item); break;
      case 'file': void view.openFileCard(item); break;
      case 'image': view.openImageSource(item); break;
      case 'bookmark': if (!parseYouTubeId(item.url)) openExternalUrl(item.url); break;
      case 'map': openExternalUrl(item.url); break;
    }
  };
  for (const type of ['pointerdown', 'mousedown', 'click', 'dblclick', 'contextmenu', 'keydown', 'focus',
    'beforeinput', 'change', 'input', 'paste', 'cut', 'dragstart', 'drop']) {
    view.inner.addEventListener(type, guard, true);
  }
}
