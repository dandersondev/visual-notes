// A Note can contain Markdown-rendered paragraphs, while a Text card often
// starts with bare text followed by browser-generated divs. Keep the original
// nodes intact so formatting and the direction of the selection survive Tab.
const INDENT = '\u00a0'.repeat(4);
const BLOCKS = 'div,p,li,h1,h2,h3,h4,h5,h6,blockquote,pre,ul,ol';

interface Line {
  parent: HTMLElement;
  offset: number;
  text?: Text;
  start: number;
}

function editorLines(editor: HTMLElement): Line[] {
  const lines: Line[] = [];
  let line: Line | undefined;
  function visit(parent: HTMLElement): void {
    const begin = (offset: number): Line => {
      line = { parent, offset, start: 0 };
      lines.push(line);
      return line;
    };
    if (!parent.firstChild && !line) begin(0);
    parent.childNodes.forEach((node, index) => {
      if (node.instanceOf(HTMLElement) && node.matches(BLOCKS)) {
        line = undefined;
        visit(node);
        line = undefined;
        return;
      }
      // Markdown rendering may leave a separator newline between blocks.
      if (node.instanceOf(Text) && /^[ \t]*\n\s*$/.test(node.data)
        && (node.previousSibling?.instanceOf(HTMLElement) && node.previousSibling.matches(BLOCKS)
          || node.nextSibling?.instanceOf(HTMLElement) && node.nextSibling.matches(BLOCKS))) return;
      const current = line ?? begin(index);
      if (node.nodeName === 'BR') {
        line = undefined;
        return;
      }
      if (node.instanceOf(HTMLElement)) {
        visit(node);
      } else if (node.instanceOf(Text)) {
        current.text ??= node;
        for (const match of node.data.matchAll(/\n/g)) {
          const next = begin(index);
          next.text = node;
          next.start = match.index + 1;
        }
      }
    });
  }
  visit(editor);
  return lines;
}

export function handleEditorTab(editor: HTMLElement, e: KeyboardEvent): void {
  if (e.key !== 'Tab' || e.ctrlKey || e.metaKey || e.altKey || e.isComposing || e.defaultPrevented) return;
  e.preventDefault();
  e.stopPropagation();
  const doc = editor.ownerDocument;
  const sel = doc.getSelection();
  if (!sel?.rangeCount || !sel.anchorNode || !sel.focusNode) return;
  const range = sel.getRangeAt(0);
  if (!editor.contains(range.commonAncestorContainer)) return;
  const lines = editorLines(editor);
  const ends = [
    { node: sel.anchorNode, offset: sel.anchorOffset },
    { node: sel.focusNode, offset: sel.focusOffset },
  ];
  const from = range.cloneRange();
  from.collapse(true);
  // A selection can begin just before a block instead of inside its text.
  const child = from.startContainer.childNodes[from.startOffset];
  if (child?.instanceOf(HTMLElement) && child.matches(BLOCKS)) from.setStart(child, 0);
  let first = 0, last = -1;
  lines.forEach(({ parent, offset, text, start }, i) => {
    const node = start && text ? text : parent;
    const index = start || offset;
    if (from.comparePoint(node, index) <= 0) first = i;
    if (range.comparePoint(node, index) > 0) return;
    if (!range.collapsed && i > first && (
      (range.endContainer === parent && range.endOffset === offset && !start)
      || (range.endContainer === text && range.endOffset === start)
    )) return;
    last = i;
  });
  // Work backwards so offsets into a shared text node stay valid.
  for (let i = last; i >= first; i--) {
    const { parent, offset, text, start } = lines[i];
    const item = parent.closest('li');
    if (item && editor.contains(item) && !offset && !start && (item === parent || item.firstChild === parent)
      && (!item.style.marginInlineStart || /^\d+em$/.test(item.style.marginInlineStart))) {
      // Move the marker with the text. Preserve the existing list structure.
      const margin = item.style.marginInlineStart;
      const level = Math.max(0, (parseFloat(margin) || 0) + (e.shiftKey ? -2 : 2));
      if (level || margin) item.setCssStyles({ marginInlineStart: level ? level + 'em' : '' });
      continue;
    }
    if (!text) {
      if (e.shiftKey) continue;
      const pad = doc.createTextNode(INDENT);
      parent.insertBefore(pad, parent.childNodes[offset] ?? null);
      for (const end of ends) {
        if (end.node !== parent) continue;
        if (end.offset === offset) { end.node = pad; end.offset = INDENT.length; }
        else if (end.offset > offset) end.offset++;
      }
      continue;
    }
    const remove = e.shiftKey ? text.data.slice(start).match(/^(?:\t|[ \u00a0]{1,4})/)?.[0].length ?? 0 : 0;
    if (e.shiftKey) text.deleteData(start, remove);
    else text.insertData(start, INDENT);
    for (const end of ends) {
      if (end.node === text && end.offset >= start) {
        end.offset = e.shiftKey ? Math.max(start, end.offset - remove) : end.offset + INDENT.length;
      } else if (!e.shiftKey && !start && end.node === parent && end.offset === offset) {
        end.node = text;
        end.offset = INDENT.length;
      }
    }
  }
  sel.setBaseAndExtent(ends[0].node, ends[0].offset, ends[1].node, ends[1].offset);
}
