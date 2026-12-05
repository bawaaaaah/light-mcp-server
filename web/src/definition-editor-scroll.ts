/** Keep the editor header, footer, and outer page in place. */
export function revealEditorBottom(element: HTMLElement): void {
  const viewport = element.closest<HTMLElement>(".qxf-editor-body");
  if (!viewport) return;
  const hidden = element.getBoundingClientRect().bottom - viewport.getBoundingClientRect().bottom;
  if (hidden > 0) viewport.scrollTop += hidden + 6;
}
