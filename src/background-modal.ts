import { App, Modal, Notice } from 'obsidian';
import { BackgroundCard, BackgroundStyle, cleanStyle, defaultStyle, limits, options, paintBackground, presets } from './background-style';

type Settings = BackgroundCard['backdrop'];
type PickerWindow = Window & { EyeDropper?: new () => { open(): Promise<{ sRGBHex: string }> } };

export class BackgroundModal extends Modal {
  private draft: Settings;
  private saved = new Map<string, BackgroundStyle>();
  private storageKey: string;

  constructor(app: App, settings: Settings, private commit: (settings: Settings, fit: boolean) => void) {
    super(app);
    this.draft = { ...settings, style: cleanStyle(settings.style) };
    this.storageKey = 'visual-notes:backgrounds:' + app.vault.getName();
  }

  override onOpen(): void {
    this.titleEl.setText('Background style');
    try {
      const data: unknown = JSON.parse(activeWindow.localStorage.getItem(this.storageKey) ?? '{}');
      if (data && typeof data === 'object') {
        for (const [name, style] of Object.entries(data)) {
          if (style && typeof style === 'object') this.saved.set(name, cleanStyle(style as BackgroundStyle));
        }
      }
    } catch { new Notice('Could not read saved background styles.'); }
    this.draw();
  }

  private persist(): void {
    try {
      const data: Record<string, BackgroundStyle> = Object.create(null) as Record<string, BackgroundStyle>;
      this.saved.forEach((style, name) => { data[name] = style; });
      activeWindow.localStorage.setItem(this.storageKey, JSON.stringify(data));
      this.draw();
    } catch { new Notice('Could not save background styles on this device.'); }
  }

  private draw(): void {
    const root = this.contentEl;
    root.empty();
    root.addClass('vn-background-editor');
    const s = this.draft.style;
    const preview = root.createDiv('vn-background-preview').createDiv('vn-background-surface');
    const paint = () => paintBackground(preview, s);
    paint();
    const row = (parent: HTMLElement, title: string) => {
      const line = parent.createDiv('vn-bg-row');
      line.createSpan({ text: title });
      return line;
    };
    const section = (title: string, open = false) => {
      const box = root.createEl('details');
      box.open = open;
      box.createEl('summary', { text: title });
      return box;
    };
    const button = (parent: HTMLElement, title: string, click: () => void) => {
      const btn = parent.createEl('button', { text: title });
      btn.addEventListener('click', click);
      return btn;
    };
    const select = (parent: HTMLElement, title: string, values: string[], value: string, change: (v: string) => void) => {
      const input = row(parent, title).createEl('select');
      input.setAttribute('aria-label', title);
      for (const text of values) input.createEl('option', { text, value: text });
      input.value = value;
      input.onchange = () => { change(input.value); paint(); };
    };
    const slider = (parent: HTMLElement, title: string, key: keyof typeof limits | 'padding') => {
      const line = row(parent, title);
      const input = line.createEl('input', { type: 'range' });
      input.setAttribute('aria-label', title);
      input.min = '0';
      input.max = String(key === 'padding' ? 200 : limits[key]);
      input.value = String(key === 'padding' ? this.draft.padding : s[key]);
      const output = line.createSpan({ text: input.value });
      input.oninput = () => {
        if (key === 'padding') this.draft.padding = Number(input.value);
        else s[key] = Number(input.value);
        output.setText(input.value);
        paint();
      };
    };
    const toggle = (parent: HTMLElement, title: string, key: 'glass' | 'shadow') => {
      const input = row(parent, title).createEl('input', { type: 'checkbox' });
      input.setAttribute('aria-label', title);
      input.checked = s[key];
      input.onchange = () => { s[key] = input.checked; paint(); };
    };
    const color = (parent: HTMLElement, title: string, key: 'color' | 'second' | 'ink' | 'edge') => {
      const line = row(parent, title);
      const picker = line.createEl('input', { type: 'color' });
      const hex = line.createEl('input', { type: 'text' });
      picker.setAttribute('aria-label', title);
      hex.setAttribute('aria-label', title + ' HEX');
      hex.maxLength = 7;
      const update = (value: string) => {
        s[key] = picker.value = hex.value = value;
        paint();
      };
      update(s[key]);
      picker.oninput = () => update(picker.value);
      hex.oninput = () => {
        if (/^#?[a-f\d]{6}$/i.test(hex.value)) update('#' + hex.value.replace('#', ''));
      };
      hex.onblur = () => update(s[key]);
      const Eye = (activeWindow as PickerWindow).EyeDropper;
      if (Eye) button(line, 'Sample', () => {
        this.containerEl.addClass('vn-bg-sampling');
        void new Eye().open().then(result => update(result.sRGBHex))
          .catch(() => { /* cancelled */ })
          .finally(() => this.containerEl.removeClass('vn-bg-sampling'));
      });
    };

    select(root, 'Preset', ['Choose a style', ...Object.keys(presets), ...Array.from(this.saved.keys(), k => 'Saved · ' + k)], 'Choose a style', name => {
      if (name === 'Choose a style') return;
      this.draft.style = cleanStyle(name.startsWith('Saved · ') ? this.saved.get(name.slice(8)) : { ...defaultStyle, ...presets[name] });
      this.draw();
    });
    const fill = section('Fill and texture', true);
    select(fill, 'Fill', options.fill, s.fill, v => { s.fill = v; });
    color(fill, 'Colour', 'color');
    color(fill, 'Gradient end', 'second');
    slider(fill, 'Angle (°)', 'angle');
    slider(fill, 'Opacity (%)', 'opacity');
    select(fill, 'Texture', options.texture, s.texture, v => { s.texture = v; });
    toggle(fill, 'Frosted glass', 'glass');

    const edge = section('Border and corners');
    select(edge, 'Border', options.border, s.border, v => { s.border = v; });
    color(edge, 'Border colour', 'edge');
    slider(edge, 'Thickness', 'thickness');
    slider(edge, 'Radius', 'radius');

    const shadow = section('Shadow and emboss');
    select(shadow, 'Emboss', options.relief, s.relief, v => { s.relief = v; });
    toggle(shadow, 'Drop shadow', 'shadow');
    color(shadow, 'Shadow colour', 'ink');
    slider(shadow, 'Opacity (%)', 'strength');
    slider(shadow, 'Blur', 'blur');
    slider(shadow, 'Distance', 'distance');
    slider(shadow, 'Direction (°)', 'direction');

    const locked = this.draft.movement === 'Locked';
    select(root, locked ? 'When unlocked' : 'Movement', ['Group', 'Independent'],
      locked ? this.draft.beforeLock ?? 'Group' : this.draft.movement, v => {
        if (v !== 'Group' && v !== 'Independent') return;
        if (locked) this.draft.beforeLock = v;
        else this.draft.movement = v;
      });
    slider(root, 'Fit padding', 'padding');
    const library = section('Save or remove presets');
    const line = row(library, '');
    const name = line.createEl('input', { type: 'text', placeholder: 'Style name' });
    name.maxLength = 60;
    button(line, 'Save preset', () => {
      const key = name.value.trim();
      if (!key || this.saved.has(key)) { new Notice('Choose a new style name.'); return; }
      this.saved.set(key, { ...s });
      this.persist();
    });
    for (const key of this.saved.keys()) button(row(library, key), 'Remove', () => {
      this.saved.delete(key);
      this.persist();
    });
    const actions = root.createDiv('vn-bg-row');
    button(actions, 'Cancel', () => this.close());
    const apply = (fit: boolean) => { this.commit(this.draft, fit); this.close(); };
    if (!locked) button(actions, 'Apply and fit', () => apply(true));
    button(actions, 'Apply', () => apply(false)).addClass('mod-cta');
  }
}
