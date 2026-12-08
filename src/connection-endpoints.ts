import type { Card, ChecklistItem } from './file-types';

// Each addressable element keeps its identity when its container changes.
export function nestedEndpoints(card: Card): { id: string }[] {
  switch (card.kind) {
    case 'column': return card.children.flatMap(child => [child, ...nestedEndpoints(child)]);
    case 'checklist':
    case 'kanban-column': return card.items;
    case 'kanban-board': return card.columns.flatMap(column => column.items);
    default: return [];
  }
}

export function endpointIds(cards: Card[]): Set<string> {
  return new Set(cards.flatMap(card => [card.id, ...nestedEndpoints(card).map(item => item.id)]));
}

export function remapNestedEndpoints(card: Card, remap: (item: { id: string }) => void): void {
  if (card.kind === 'column') {
    for (const child of card.children) {
      remap(child);
      remapNestedEndpoints(child, remap);
    }
  } else if (card.kind === 'checklist') {
    const parents = new Map<string, ChecklistItem>(card.items.map(item => [item.id, item]));
    card.items.forEach(remap);
    for (const item of card.items) {
      if (item.parentId) item.parentId = parents.get(item.parentId)?.id ?? item.parentId;
    }
  } else {
    nestedEndpoints(card).forEach(remap);
  }
}
