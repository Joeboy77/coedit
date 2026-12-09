export const CLOSE_CODES = {
  invalidHello: 4400,
  unauthorized: 4401,
  declined: 4402,
  roomFull: 4403,
  roomNotFound: 4404,
  removed: 4405,
  approvalTimeout: 4406,
  notAllowed: 4407,
  helloTimeout: 4408,
  duplicateUser: 4409,
  hostOffline: 4410,
  roomEnded: 4411,
  unsupportedProtocol: 4426,
  rateLimited: 4429,
} as const;

export type CloseReason = keyof typeof CLOSE_CODES;
