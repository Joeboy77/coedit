import { LOCAL_ORIGIN, REMOTE_ORIGIN } from '@coedit/core';
import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { DocumentBinding, type DocumentBindingOptions } from '../../src/binding/documentBinding.js';
import {
  FakeDocument,
  flushMicrotasks,
  settleDocument,
  type FakeDocumentOptions,
} from './support/fakeDocument.js';

function bind(
  initial: string,
  documentOptions: FakeDocumentOptions = {},
  bindingOptions: DocumentBindingOptions = {},
  documentText = initial,
) {
  const ydoc = new Y.Doc();
  const ytext = ydoc.getText('content');
  ytext.insert(0, initial);
  const document = new FakeDocument(documentText, documentOptions);
  const binding = new DocumentBinding(ytext, document, bindingOptions);
  document.onChange((changes, version) => {
    binding.handleDocumentChange(changes, version);
  });
  const localOrigins: unknown[] = [];
  ydoc.on('update', (_update: Uint8Array, origin: unknown) => {
    localOrigins.push(origin);
  });
  const remote = (change: (text: Y.Text) => void): void => {
    ydoc.transact(() => {
      change(ytext);
    }, REMOTE_ORIGIN);
  };
  return { ydoc, ytext, document, binding, localOrigins, remote };
}

describe('DocumentBinding', () => {
  it('refuses typing inside a lock and puts the shared text back in the editor', async () => {
    const locked = { from: 4, to: 8 };
    const { ytext, document } = bind(
      'aaa\nbbb\nccc\n',
      {},
      {
        isLocked: (edit) =>
          edit.deleteLength > 0
            ? edit.offset < locked.to && edit.offset + edit.deleteLength > locked.from
            : edit.offset > locked.from && edit.offset < locked.to,
      },
    );
    document.typeMany([
      { offset: 0, deleteLength: 0, insertText: 'X' },
      { offset: 5, deleteLength: 0, insertText: 'Y' },
    ]);
    await settleDocument(document);

    expect(ytext.toJSON()).toBe('Xaaa\nbbb\nccc\n');
    expect(document.getText()).toBe('Xaaa\nbbb\nccc\n');

    document.type(9, 0, 'Z');
    await settleDocument(document);
    expect(ytext.toJSON()).toBe('Xaaa\nbbb\nZccc\n');
  });

  it('drops locked typing that arrives while a remote change is being applied', async () => {
    const { ytext, document, remote } = bind(
      'aaa\nbbb\n',
      {},
      { isLocked: (edit) => edit.offset > 4 && edit.offset < 8 },
    );
    remote((text) => {
      text.insert(0, '!');
    });
    document.type(6, 0, 'Q');
    document.type(1, 0, 'W');
    await settleDocument(document);

    expect(ytext.toJSON()).toBe(document.getText());
    expect(ytext.toJSON().includes('Q')).toBe(false);
    expect(ytext.toJSON().includes('W')).toBe(true);
  });

  it('sends local typing into the shared text as a local edit', () => {
    const { ytext, document, localOrigins } = bind('hello');
    document.type(5, 0, ' world');

    expect(ytext.toJSON()).toBe('hello world');
    expect(localOrigins).toEqual([LOCAL_ORIGIN]);
  });

  it('applies multi-cursor changes from one event', () => {
    const { ytext, document } = bind('abc');
    document.typeMany([
      { offset: 0, deleteLength: 0, insertText: 'X' },
      { offset: 1, deleteLength: 1, insertText: 'YY' },
      { offset: 3, deleteLength: 0, insertText: 'Z' },
    ]);

    expect(ytext.toJSON()).toBe('XaYYcZ');
    expect(document.getText()).toBe('XaYYcZ');
  });

  it('applies remote changes to the document without echoing them back', async () => {
    const { ytext, document, binding, remote, localOrigins } = bind('hello');
    remote((text) => {
      text.insert(0, '> ');
    });
    await settleDocument(document);

    expect(document.getText()).toBe('> hello');
    expect(ytext.toJSON()).toBe('> hello');
    expect(localOrigins).toEqual([REMOTE_ORIGIN]);
    expect(binding.isIdle).toBe(true);
  });

  it('keeps a keystroke that lands before a pending remote edit', async () => {
    const { ytext, document, remote } = bind('hello');
    remote((text) => {
      text.insert(5, '!');
    });
    document.type(0, 0, 'Oh, ');
    await settleDocument(document);

    expect(document.getText()).toBe('Oh, hello!');
    expect(ytext.toJSON()).toBe('Oh, hello!');
  });

  it('keeps a keystroke that lands after the echo but before the edit resolves', async () => {
    const { ytext, document, remote } = bind('abc');
    remote((text) => {
      text.insert(3, 'd');
    });
    await flushMicrotasks();
    document.settleOne();
    document.type(0, 0, '_');
    await settleDocument(document);

    expect(document.getText()).toBe('_abcd');
    expect(ytext.toJSON()).toBe('_abcd');
  });

  it('waits for an echo that arrives after the edit resolves', async () => {
    const { ytext, document, binding, remote } = bind('abc', { echoAfterResolve: true });
    remote((text) => {
      text.insert(0, 'x');
    });
    await flushMicrotasks();
    document.settleOne();
    await flushMicrotasks();

    expect(binding.isIdle).toBe(false);
    await settleDocument(document);
    expect(document.getText()).toBe('xabc');
    expect(ytext.toJSON()).toBe('xabc');
    expect(binding.isIdle).toBe(true);
  });

  it('converges when remote changes keep arriving during an apply', async () => {
    const { ytext, document, remote } = bind('0');
    remote((text) => {
      text.insert(1, '1');
    });
    remote((text) => {
      text.insert(2, '2');
    });
    await flushMicrotasks();
    document.settleOne();
    remote((text) => {
      text.insert(0, '<');
    });
    document.type(document.getText().length, 0, '>');
    await settleDocument(document);

    expect(document.getText()).toBe(ytext.toJSON());
    expect(document.getText()).toBe('<012>');
  });

  it('handles emoji and CRLF text without splitting characters', async () => {
    const { ytext, document, remote } = bind('😀\r\n😀');
    remote((text) => {
      text.insert(2, '😁');
      text.insert(text.length, '\r\nend');
    });
    document.type(0, 0, 'é');
    await settleDocument(document);

    expect(document.getText()).toBe(ytext.toJSON());
    expect(document.getText()).toBe('é😀😁\r\n😀\r\nend');
  });

  it('brings a document that opened with different text in line with the shared text', async () => {
    const { document, ytext } = bind('shared', {}, {}, 'stale');
    await settleDocument(document);

    expect(document.getText()).toBe('shared');
    expect(ytext.toJSON()).toBe('shared');
  });

  it('reports drift and stops when the document never accepts edits', async () => {
    const onDrift = vi.fn();
    const { document, binding, remote } = bind(
      'a',
      { rejectEveryApply: true },
      { maxRounds: 3, onDrift },
    );
    remote((text) => {
      text.insert(1, 'b');
    });
    await settleDocument(document);

    expect(onDrift).toHaveBeenCalledWith('not_converging');
    expect(binding.hasFailed).toBe(true);
    await binding.whenIdle();
  });

  it('treats a failing apply like a rejected one', async () => {
    const onDrift = vi.fn();
    const { document, remote } = bind('a', { throwOnApply: true }, { maxRounds: 2, onDrift });
    remote((text) => {
      text.insert(0, 'b');
    });
    await settleDocument(document);

    expect(onDrift).toHaveBeenCalledOnce();
  });

  it('does not send back a reload that lands on the shared text during an apply', async () => {
    const { ytext, document, remote } = bind('base\n');
    remote((text) => {
      text.insert(5, 'host line\n');
    });
    document.reload(ytext.toJSON());
    await settleDocument(document);
    expect(ytext.toJSON()).toBe('base\nhost line\n');
    expect(document.getText()).toBe('base\nhost line\n');
    document.type(document.getText().length, 0, 'guest\n');
    expect(ytext.toJSON()).toBe('base\nhost line\nguest\n');
  });

  it('ignores a reload while idle that matches the shared text', () => {
    const { ytext, document, localOrigins } = bind('same');
    document.reload('same');
    expect(ytext.toJSON()).toBe('same');
    expect(localOrigins).toEqual([]);
  });

  it('traces applies, results and document changes without their text', async () => {
    const events: string[] = [];
    const { document, remote } = bind('ab', {}, { onTrace: (event) => events.push(event) });
    remote((text) => {
      text.insert(2, 'secret');
    });
    await settleDocument(document);
    document.type(0, 0, 'x');
    expect(events).toEqual([
      'apply v1: 2 to 8',
      'change v2 in applying: 2-0+6',
      'applied true at v2',
      'finish with 0 user edits',
      'change v3 in idle: 0-0+1',
    ]);
    expect(events.join('\n')).not.toContain('secret');
  });

  it('resolves idle waiters once converged', async () => {
    const { document, binding, remote } = bind('a');
    remote((text) => {
      text.insert(1, 'b');
    });
    let idle = false;
    void binding.whenIdle().then(() => {
      idle = true;
    });
    await flushMicrotasks();
    expect(idle).toBe(false);
    await settleDocument(document);

    expect(idle).toBe(true);
  });

  it('stops following the shared text after disposal', async () => {
    const { document, binding, remote, ytext } = bind('a');
    binding.dispose();
    binding.dispose();
    remote((text) => {
      text.insert(1, 'b');
    });
    document.type(0, 0, 'z');
    await settleDocument(document);

    expect(document.getText()).toBe('za');
    expect(ytext.toJSON()).toBe('ab');
  });
});

interface Replica {
  readonly ydoc: Y.Doc;
  readonly document: FakeDocument;
  readonly inbox: Uint8Array[];
}

function replicaPair(initial: string, echoAfterResolve: boolean): [Replica, Replica] {
  const make = (): Replica => {
    const ydoc = new Y.Doc();
    ydoc.getText('content').insert(0, initial);
    return { ydoc, document: new FakeDocument(initial, { echoAfterResolve }), inbox: [] };
  };
  const left = make();
  const right = make();
  Y.applyUpdate(right.ydoc, Y.encodeStateAsUpdate(left.ydoc), REMOTE_ORIGIN);
  Y.applyUpdate(left.ydoc, Y.encodeStateAsUpdate(right.ydoc), REMOTE_ORIGIN);
  for (const [self, other] of [
    [left, right],
    [right, left],
  ] as const) {
    self.ydoc.on('update', (update: Uint8Array, origin: unknown) => {
      if (origin !== REMOTE_ORIGIN) {
        other.inbox.push(update);
      }
    });
    const binding = new DocumentBinding(self.ydoc.getText('content'), self.document);
    self.document.onChange((changes, version) => {
      binding.handleDocumentChange(changes, version);
    });
  }
  return [left, right];
}

function deliver(replica: Replica, count: number): void {
  for (const update of replica.inbox.splice(0, count)) {
    Y.applyUpdate(replica.ydoc, update, REMOTE_ORIGIN);
  }
}

async function quiesce(replicas: readonly Replica[]): Promise<void> {
  for (let round = 0; round < 200; round += 1) {
    for (const replica of replicas) {
      deliver(replica, replica.inbox.length);
      await settleDocument(replica.document);
    }
    if (
      replicas.every(
        (replica) => replica.inbox.length === 0 && replica.document.pendingApplies === 0,
      )
    ) {
      return;
    }
  }
  throw new Error('Replicas did not quiesce.');
}

function safeOffset(text: string, fraction: number): number {
  const offset = Math.floor(fraction * text.length);
  const before = text.charCodeAt(offset - 1);
  const at = text.charCodeAt(offset);
  const splits =
    (before === 0x0d && at === 0x0a) ||
    (before >= 0xd800 && before <= 0xdbff && at >= 0xdc00 && at <= 0xdfff);
  return splits ? offset - 1 : offset;
}

const action = fc.oneof(
  fc.record({
    kind: fc.constant('type' as const),
    side: fc.integer({ min: 0, max: 1 }),
    at: fc.double({ min: 0, max: 1, noNaN: true }),
    remove: fc.nat({ max: 3 }),
    insert: fc.string({ unit: fc.constantFrom('a', 'é', '😀', '\r\n', '中'), maxLength: 3 }),
  }),
  fc.record({
    kind: fc.constant('deliver' as const),
    side: fc.integer({ min: 0, max: 1 }),
    count: fc.nat({ max: 3 }),
  }),
  fc.record({ kind: fc.constant('settle' as const), side: fc.integer({ min: 0, max: 1 }) }),
);

describe('DocumentBinding under random interleavings', () => {
  it('keeps both editors and both shared texts identical', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(action, { maxLength: 60 }),
        fc.boolean(),
        async (actions, lateEcho) => {
          const replicas = replicaPair('start 😀\r\n', lateEcho);
          for (const step of actions) {
            const replica = replicas[step.side];
            if (replica === undefined) {
              continue;
            }
            if (step.kind === 'type') {
              replica.document.typeAgainst((text) => {
                const start = safeOffset(text, step.at);
                const end = safeOffset(
                  text,
                  Math.min(1, step.at + step.remove / Math.max(1, text.length)),
                );
                return {
                  offset: start,
                  deleteLength: Math.max(0, end - start),
                  insertText: step.insert,
                };
              });
            } else if (step.kind === 'deliver') {
              deliver(replica, step.count);
            } else {
              await flushMicrotasks();
              replica.document.settleOne();
            }
          }
          await quiesce(replicas);
          const [left, right] = replicas;
          const finalText = left.ydoc.getText('content').toJSON();
          expect(right.ydoc.getText('content').toJSON()).toBe(finalText);
          expect(left.document.getText()).toBe(finalText);
          expect(right.document.getText()).toBe(finalText);
        },
      ),
      {
        numRuns: Number(process.env['FUZZ_RUNS'] ?? '150'),
        seed: -770579450,
        path: '80:3:1:7:8:8:10:11:16:20:20:23:26:25:27:27',
        endOnFailure: true,
      },
    );
  });

  it('never loses or duplicates typed text', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.record({
            side: fc.integer({ min: 0, max: 1 }),
            at: fc.double({ min: 0, max: 1, noNaN: true }),
            deliver: fc.nat({ max: 2 }),
            settle: fc.boolean(),
          }),
          { maxLength: 40 },
        ),
        fc.boolean(),
        async (steps, lateEcho) => {
          const replicas = replicaPair('', lateEcho);
          const tokens: string[] = [];
          for (const [index, step] of steps.entries()) {
            const replica = replicas[step.side];
            if (replica === undefined) {
              continue;
            }
            const token = `<${String(step.side)}.${String(index)}>`;
            replica.document.typeAgainst((text) => ({
              offset: text.lastIndexOf('>', Math.floor(step.at * text.length) - 1) + 1,
              deleteLength: 0,
              insertText: token,
            }));
            tokens.push(token);
            deliver(replica, step.deliver);
            if (step.settle) {
              await flushMicrotasks();
              replica.document.settleOne();
            }
          }
          await quiesce(replicas);
          const finalText = replicas[0].document.getText();
          expect(replicas[1].document.getText()).toBe(finalText);
          for (const token of tokens) {
            expect(finalText.split(token).length - 1).toBe(1);
          }
          expect(finalText.length).toBe(tokens.join('').length);
        },
      ),
      { numRuns: Number(process.env['FUZZ_RUNS'] ?? '150') },
    );
  });
});
