type Section = 'buy' | 'calendar' | 'cushion';
let intent: Section | null = null;
export function openSection(section: Section) {
  intent = section;
  requestAnimationFrame(revealSection);
}
export function revealSection() {
  if (!intent) return;
  const panel = document.getElementById('fh-p2-' + intent);
  if (!(panel instanceof HTMLDetailsElement) || !panel.getClientRects().length) return;
  panel.open = true;
  panel.scrollIntoView({ block: 'center' });
  intent = null;
}
