/** Original white-on-transparent masks. The chooser and attachment use the same SVG. */
const patterns = [
  ["dot", '<circle cx="32" cy="32" r="14"/>'],
  ["star", '<path d="M32 4 39 23 60 24 44 38 49 59 32 47 15 59 20 38 4 24 25 23Z"/>'],
  ["rays", '<path d="M29 4h6l-1 18h-4z M50 10l4 4-14 12-2-2z M60 29v6l-18-1v-4z M54 50l-4 4-12-14 2-2z M35 60h-6l1-18h4z M14 54l-4-4 14-12 2 2z M4 35v-6l18 1v4z M10 14l4-4 12 14-2 2z"/>'],
  ["rings", '<g fill="none" stroke="white" stroke-width="4"><circle cx="32" cy="32" r="13"/><circle cx="32" cy="32" r="26"/></g>'],
] as const;

export const genericGobos = patterns.map(([name, geometry]) => {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64" fill="white">${geometry}</svg>`;
  return { name, svg, preview: `data:image/svg+xml,${encodeURIComponent(svg)}` };
});
