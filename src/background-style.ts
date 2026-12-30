import type { Card, GroupCard } from './file-types';

export const defaultStyle = {
  fill: 'Solid', color: '#cddbf1', second: '#f9d6e5', angle: 135, opacity: 100,
  radius: 16, border: 'None', thickness: 2, edge: '#7184a1',
  shadow: false, ink: '#172132', strength: 24, distance: 10, direction: 90, blur: 24,
  relief: 'None', texture: 'None', glass: false,
};
export type BackgroundStyle = typeof defaultStyle;
export type BackgroundCard = GroupCard & { backdrop: NonNullable<GroupCard['backdrop']> };
export function isBackground(card: Card): card is BackgroundCard {
  return card.kind === 'group' && !!card.backdrop;
}
export function isFixed(card: Card): boolean {
  return isBackground(card) && card.backdrop.movement === 'Locked';
}

export const presets: Record<string, Partial<BackgroundStyle>> = {
  'Flat colour': { radius: 0 },
  'Floating paper': { color: '#fffaf0', texture: 'Paper', shadow: true, radius: 5 },
  'Soft shadow': { shadow: true, blur: 40, strength: 18 },
  Embossed: { relief: 'Raised' },
  Recessed: { relief: 'Inset' },
  Outlined: { border: 'Solid', opacity: 0 },
  'Frosted glass': { glass: true, color: '#ffffff', opacity: 35, border: 'Solid', thickness: 1, edge: '#ffffff' },
  'Pastel gradient': { fill: 'Linear' },
};

// Both board data and locally saved styles can come from outside this editor.
export function cleanStyle(input: Partial<BackgroundStyle> = {}): BackgroundStyle {
  const s = { ...defaultStyle };
  for (const key of ['color', 'second', 'edge', 'ink'] as const) {
    const value = input[key];
    if (typeof value === 'string' && /^#[\da-f]{6}$/i.test(value)) s[key] = value;
  }
  for (const key of ['angle', 'opacity', 'radius', 'thickness', 'strength', 'distance', 'direction', 'blur'] as const) {
    const value = input[key];
    if (typeof value === 'number' && Number.isFinite(value)) s[key] = Math.max(0, Math.min(value, limits[key]));
  }
  for (const key of ['fill', 'border', 'relief', 'texture'] as const) {
    const value = input[key];
    if (value && options[key].includes(value)) s[key] = value;
  }
  s.glass = input.glass === true;
  s.shadow = input.shadow === true;
  return s;
}

export const limits = { angle: 360, opacity: 100, radius: 500, thickness: 24, strength: 100, distance: 80, direction: 360, blur: 100 };
export const options = {
  fill: ['Solid', 'Linear', 'Radial'],
  border: ['None', 'Solid', 'Dashed', 'Dotted'],
  relief: ['None', 'Raised', 'Inset'],
  texture: ['None', 'Paper', 'Grain', 'Dots', 'Noise'],
};

export function paintBackground(el: HTMLElement, style: BackgroundStyle): void {
  const s = cleanStyle(style);
  const alpha = (percent: number) => Math.round(percent * 2.55).toString(16).padStart(2, '0');
  const colors = s.color + alpha(s.opacity) + ', ' + s.second + alpha(s.opacity);
  const fill = s.fill === 'Linear' ? `linear-gradient(${s.angle}deg, ${colors})`
    : s.fill === 'Radial' ? `radial-gradient(${colors})` : s.color + alpha(s.opacity);
  const radians = s.direction * Math.PI / 180;
  const shadows: string[] = [];
  if (s.shadow) shadows.push(`${Math.cos(radians) * s.distance}px ${Math.sin(radians) * s.distance}px ${s.blur}px ${s.ink + alpha(s.strength)}`);
  if (s.relief !== 'None') {
    const d = s.relief === 'Raised' ? 4 : -4;
    shadows.push(`inset ${d}px ${d}px 8px #ffffff80, inset ${-d}px ${-d}px 8px #00000038`);
  }
  el.dataset.texture = s.texture;
  el.toggleClass('is-glass', s.glass);
  el.setCssProps({
    '--vn-bg-fill': fill,
    '--vn-bg-radius': s.radius === limits.radius ? '50%' : s.radius + 'px',
    '--vn-bg-border': `${s.thickness}px ${s.border.toLowerCase()} ${s.edge}`,
    '--vn-bg-shadow': shadows.join(', ') || 'none',
  });
}
