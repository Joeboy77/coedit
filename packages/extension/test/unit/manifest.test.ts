import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { EXTENSION_NAME, PUBLISHER, VIEW_CONTAINER_ID, VIEW_IDS } from '../../src/constants.js';
import { COMMAND_IDS } from '../../src/ui/commandIds.js';

interface Manifest {
  name: string;
  publisher: string;
  main: string;
  contributes: {
    viewsContainers: { activitybar: { id: string }[] };
    views: Record<string, { id: string }[]>;
    viewsWelcome: { view: string }[];
    commands: { command: string }[];
    configuration: { properties: Record<string, { default?: unknown } | undefined> };
  };
}

const manifest = JSON.parse(
  readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
) as Manifest;

describe('extension manifest', () => {
  it('matches the identity constants used in code', () => {
    expect(manifest.publisher).toBe(PUBLISHER);
    expect(manifest.name).toBe(EXTENSION_NAME);
  });

  it('points at the bundled entry point', () => {
    expect(manifest.main).toBe('./dist/extension.js');
  });

  it('contributes the CoEdit view container', () => {
    expect(
      manifest.contributes.viewsContainers.activitybar.map((container) => container.id),
    ).toEqual([VIEW_CONTAINER_ID]);
  });

  it('contributes exactly the views the code registers', () => {
    const contributed = (manifest.contributes.views[VIEW_CONTAINER_ID] ?? []).map(
      (view) => view.id,
    );

    expect(contributed).toEqual(Object.values(VIEW_IDS));
  });

  it('gives every view welcome content', () => {
    const welcomed = new Set(manifest.contributes.viewsWelcome.map((entry) => entry.view));

    expect([...welcomed]).toEqual(Object.values(VIEW_IDS));
  });

  it('contributes every command the code registers', () => {
    const contributed = manifest.contributes.commands.map((command) => command.command);

    expect(contributed.sort()).toEqual(Object.values(COMMAND_IDS).sort());
  });

  it('declares the relay address setting with the public relay as default', () => {
    const setting = manifest.contributes.configuration.properties['coedit.serverUrl'];

    expect(setting?.default).toBe('https://coedit-relay.onrender.com');
  });
});
