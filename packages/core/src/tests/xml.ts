export interface XmlElement {
  readonly name: string;
  readonly attributes: ReadonlyMap<string, string>;
  readonly children: readonly XmlElement[];
  readonly text: string;
}

interface OpenElement {
  readonly name: string;
  readonly attributes: Map<string, string>;
  readonly children: XmlElement[];
  text: string;
}

export const MAX_XML_DEPTH = 64;
export const MAX_XML_ELEMENTS = 200_000;

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  lt: '<',
  gt: '>',
  amp: '&',
  quot: '"',
  apos: "'",
};

export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[A-Za-z]+);/g, (whole, body: string) => {
    if (body.startsWith('#x') || body.startsWith('#')) {
      const code = body.startsWith('#x')
        ? Number.parseInt(body.slice(2), 16)
        : Number.parseInt(body.slice(1), 10);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return NAMED_ENTITIES[body] ?? whole;
  });
}

function readAttributes(source: string): Map<string, string> {
  const attributes = new Map<string, string>();
  const pattern = /([^\s=/>]+)\s*=\s*("([^"]*)"|'([^']*)')/g;
  for (const match of source.matchAll(pattern)) {
    const name = match[1];
    const value = match[3] ?? match[4] ?? '';
    if (name !== undefined && !attributes.has(name)) {
      attributes.set(name, decodeEntities(value));
    }
  }
  return attributes;
}

function freeze(open: OpenElement): XmlElement {
  return {
    name: open.name,
    attributes: open.attributes,
    children: open.children,
    text: open.text,
  };
}

function localName(name: string): string {
  const colon = name.indexOf(':');
  return colon === -1 ? name : name.slice(colon + 1);
}

export function parseXml(source: string): XmlElement | null {
  const stack: OpenElement[] = [];
  let root: XmlElement | null = null;
  let index = 0;
  let count = 0;
  const appendText = (text: string): void => {
    const top = stack[stack.length - 1];
    if (top !== undefined) {
      top.text += text;
    }
  };
  while (index < source.length) {
    const next = source.indexOf('<', index);
    if (next === -1) {
      appendText(decodeEntities(source.slice(index)));
      break;
    }
    if (next > index) {
      appendText(decodeEntities(source.slice(index, next)));
    }
    if (source.startsWith('<!--', next)) {
      const end = source.indexOf('-->', next + 4);
      if (end === -1) {
        return null;
      }
      index = end + 3;
      continue;
    }
    if (source.startsWith('<![CDATA[', next)) {
      const end = source.indexOf(']]>', next + 9);
      if (end === -1) {
        return null;
      }
      appendText(source.slice(next + 9, end));
      index = end + 3;
      continue;
    }
    if (source.startsWith('<?', next) || source.startsWith('<!', next)) {
      const end = source.indexOf('>', next + 2);
      if (end === -1) {
        return null;
      }
      index = end + 1;
      continue;
    }
    const end = source.indexOf('>', next + 1);
    if (end === -1) {
      return null;
    }
    const body = source.slice(next + 1, end);
    index = end + 1;
    if (body.startsWith('/')) {
      const name = localName(body.slice(1).trim());
      const open = stack.pop();
      if (open?.name !== name) {
        return null;
      }
      const element = freeze(open);
      const parent = stack[stack.length - 1];
      if (parent === undefined) {
        root ??= element;
      } else {
        parent.children.push(element);
      }
      continue;
    }
    const selfClosing = body.endsWith('/');
    const inner = selfClosing ? body.slice(0, -1) : body;
    const nameMatch = /^\s*([^\s/>]+)/.exec(inner);
    if (nameMatch?.[1] === undefined) {
      return null;
    }
    count += 1;
    if (count > MAX_XML_ELEMENTS || stack.length >= MAX_XML_DEPTH) {
      return null;
    }
    const open: OpenElement = {
      name: localName(nameMatch[1]),
      attributes: readAttributes(inner.slice(nameMatch[0].length)),
      children: [],
      text: '',
    };
    if (selfClosing) {
      const parent = stack[stack.length - 1];
      if (parent === undefined) {
        root ??= freeze(open);
      } else {
        parent.children.push(freeze(open));
      }
    } else {
      stack.push(open);
    }
  }
  return stack.length === 0 ? root : null;
}
