export type Child = Node | string | null | undefined | false;

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: { className?: string; title?: string; text?: string } = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  if (props.className !== undefined) {
    element.className = props.className;
  }
  if (props.title !== undefined) {
    element.title = props.title;
  }
  if (props.text !== undefined) {
    element.textContent = props.text;
  }
  for (const child of children) {
    if (child !== null && child !== undefined && child !== false) {
      element.append(child);
    }
  }
  return element;
}

export function button(text: string, onClick: () => void, className = 'button'): HTMLButtonElement {
  const element = el('button', { className, text });
  element.type = 'button';
  element.addEventListener('click', onClick);
  return element;
}

export function clear(element: HTMLElement): void {
  element.replaceChildren();
}
