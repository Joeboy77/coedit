export const PUBLISHER = 'Joeboy';
export const EXTENSION_NAME = 'coedit';
export const EXTENSION_ID = `${PUBLISHER}.${EXTENSION_NAME}`;
export const OUTPUT_CHANNEL_NAME = 'CoEdit';
export const VIEW_CONTAINER_ID = 'coedit';

export const VIEW_IDS = {
  participants: 'coedit.participants',
  sharedFiles: 'coedit.sharedFiles',
  session: 'coedit.session',
  debug: 'coedit.debug',
  aiChat: 'coedit.aiChat',
} as const;
export const WALKTHROUGH_ID = `${EXTENSION_ID}#gettingStarted`;
