type Section = 'buy' | 'calendar' | 'cushion';
let intent: Section | null = null;
export function openSection(section: Section) {
  intent = section;
}
export function planningIntent() {
  return intent;
}
export function clearIntent() {
  intent = null;
}
