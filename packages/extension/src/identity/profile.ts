import * as vscode from 'vscode';
import {
  normaliseDisplayName,
  normaliseEmail,
  resolveDisplayName,
  suggestedCreditEmail,
} from './displayName.js';

export const PROFILE_CONFIRMED_KEY = 'coedit.profileConfirmed';

export interface Profile {
  readonly displayName: string;
  readonly creditEmail: string | null;
}

export class ProfileCancelledError extends Error {
  constructor() {
    super('CoEdit needs a display name before you can share or join.');
    this.name = 'ProfileCancelledError';
  }
}

function settings(): vscode.WorkspaceConfiguration {
  return vscode.workspace.getConfiguration('coedit');
}

export class ProfileStore {
  constructor(private readonly state: vscode.Memento) {}

  async current(): Promise<Profile> {
    const config = settings();
    return {
      displayName: await resolveDisplayName(config.get<string>('displayName', '')),
      creditEmail: normaliseEmail(config.get<string>('creditEmail', '')),
    };
  }

  async ensure(): Promise<Profile> {
    if (this.state.get<boolean>(PROFILE_CONFIRMED_KEY, false)) {
      return this.current();
    }
    return this.edit();
  }

  async edit(): Promise<Profile> {
    const config = settings();
    const name = await vscode.window.showInputBox({
      title: 'CoEdit profile (1 of 2)',
      prompt: 'The name other participants see.',
      value: await resolveDisplayName(config.get<string>('displayName', '')),
      ignoreFocusOut: true,
      validateInput: (value) =>
        normaliseDisplayName(value) === null ? 'Enter a name of 1 to 64 characters.' : null,
    });
    const displayName = name === undefined ? null : normaliseDisplayName(name);
    if (displayName === null) {
      throw new ProfileCancelledError();
    }
    const email = await vscode.window.showInputBox({
      title: 'CoEdit profile (2 of 2)',
      prompt: 'Email for Git co-author credit. Leave empty to skip credit.',
      value: (await suggestedCreditEmail(config.get<string>('creditEmail', ''))) ?? '',
      ignoreFocusOut: true,
      validateInput: (value) =>
        value.trim() === '' || normaliseEmail(value) !== null ? null : 'Enter a valid email.',
    });
    if (email === undefined) {
      throw new ProfileCancelledError();
    }
    return this.save({ displayName, creditEmail: normaliseEmail(email) });
  }

  async save(profile: Profile): Promise<Profile> {
    const config = settings();
    await config.update('displayName', profile.displayName, vscode.ConfigurationTarget.Global);
    await config.update(
      'creditEmail',
      profile.creditEmail ?? '',
      vscode.ConfigurationTarget.Global,
    );
    await this.state.update(PROFILE_CONFIRMED_KEY, true);
    return profile;
  }
}
