import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import { configuredInviteExpiry, type HostSession } from '../session/hostSession.js';
import { INVITE_EXPIRIES, type InviteExpiry } from '../session/hostInvites.js';
import { inviteQrHtml } from './inviteQr.js';
import { describeInvite, EXPIRY_LABELS, revokedMessage } from './inviteText.js';

export const NEW_LINK_CHOICE = 'New Invite Link';

async function pickExpiry(): Promise<InviteExpiry | null> {
  const preferred = configuredInviteExpiry();
  const picked = await vscode.window.showQuickPick(
    INVITE_EXPIRIES.map((expiry) => ({
      label: EXPIRY_LABELS[expiry],
      description: expiry === preferred ? 'default' : '',
      expiry,
    })),
    { title: 'New invite link', placeHolder: 'When should the link stop working?' },
  );
  return picked?.expiry ?? null;
}

export async function newInviteLink(session: HostSession): Promise<void> {
  const expiry = await pickExpiry();
  if (expiry === null) {
    return;
  }
  const link = await session.createInvite(expiry);
  await vscode.env.clipboard.writeText(link);
  void vscode.window.showInformationMessage(
    `New invite link copied. ${EXPIRY_LABELS[expiry]}. Older links still work until you revoke them.`,
  );
}

export async function copyInviteLink(session: HostSession): Promise<boolean> {
  const link = session.inviteLink;
  if (link !== null) {
    await vscode.env.clipboard.writeText(link);
    return true;
  }
  const choice = await vscode.window.showWarningMessage(
    'Your invite link has expired or was revoked. Make a new one?',
    NEW_LINK_CHOICE,
  );
  if (choice === NEW_LINK_CHOICE) {
    await newInviteLink(session);
  }
  return false;
}

export async function revokeInviteLinks(session: HostSession): Promise<void> {
  const invites = session.activeInvites;
  if (invites.length === 0) {
    void vscode.window.showInformationMessage('There are no working invite links to revoke.');
    return;
  }
  const now = Date.now();
  const currentId = session.currentInviteId;
  const picked = await vscode.window.showQuickPick(
    invites.map((invite) => ({
      ...describeInvite(invite, currentId, now, (at) => new Date(at).toLocaleString()),
      inviteId: invite.inviteId,
    })),
    {
      title: 'Revoke invite links',
      placeHolder: 'Choose the links that should stop working',
      canPickMany: true,
    },
  );
  if (picked === undefined || picked.length === 0) {
    return;
  }
  const revoked = await session.revokeInvites(picked.map((item) => item.inviteId));
  void vscode.window.showInformationMessage(revokedMessage(revoked));
}

export const INVITE_QR_VIEW_TYPE = 'coedit.inviteQr';

export async function showInviteQrCode(session: HostSession): Promise<vscode.WebviewPanel | null> {
  const link = session.inviteLink;
  if (link === null) {
    await copyInviteLink(session);
    return null;
  }
  const panel = vscode.window.createWebviewPanel(
    INVITE_QR_VIEW_TYPE,
    'CoEdit Invite',
    vscode.ViewColumn.Active,
    { enableScripts: false, localResourceRoots: [] },
  );
  panel.webview.html = inviteQrHtml(
    link,
    randomBytes(16).toString('base64'),
    panel.webview.cspSource,
  );
  return panel;
}
