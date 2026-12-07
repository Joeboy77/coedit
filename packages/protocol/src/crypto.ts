import sodium from 'libsodium-wrappers';
import { NONCE_BYTES } from './envelope.js';

export const ROOM_KEY_BYTES = 32;

let ready = false;

export async function initCrypto(): Promise<void> {
  await sodium.ready;
  ready = true;
}

function requireReady(): void {
  if (!ready) {
    throw new Error('initCrypto() must complete before using CoEdit crypto.');
  }
}

export function randomBytes(length: number): Uint8Array {
  requireReady();
  return sodium.randombytes_buf(length);
}

export function toBase64Url(bytes: Uint8Array): string {
  requireReady();
  return sodium.to_base64(bytes, sodium.base64_variants.URLSAFE_NO_PADDING);
}

export function fromBase64Url(text: string): Uint8Array | null {
  requireReady();
  if (!/^[A-Za-z0-9_-]*$/.test(text)) {
    return null;
  }
  try {
    return sodium.from_base64(text, sodium.base64_variants.URLSAFE_NO_PADDING);
  } catch {
    return null;
  }
}

export function randomId(byteLength = 16): string {
  return toBase64Url(randomBytes(byteLength));
}

export function generateRoomKey(): Uint8Array {
  return randomBytes(ROOM_KEY_BYTES);
}

export function encodeRoomKey(key: Uint8Array): string {
  return toBase64Url(key);
}

export function decodeRoomKey(text: string): Uint8Array | null {
  const key = fromBase64Url(text);
  return key?.length === ROOM_KEY_BYTES ? key : null;
}

export interface Sealed {
  readonly nonce: Uint8Array;
  readonly ciphertext: Uint8Array;
}

export function seal(key: Uint8Array, associatedData: Uint8Array, plaintext: Uint8Array): Sealed {
  const nonce = randomBytes(NONCE_BYTES);
  const ciphertext = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(
    plaintext,
    associatedData,
    null,
    nonce,
    key,
  );
  return { nonce, ciphertext };
}

export function open(
  key: Uint8Array,
  associatedData: Uint8Array,
  nonce: Uint8Array,
  ciphertext: Uint8Array,
): Uint8Array | null {
  requireReady();
  if (nonce.length !== NONCE_BYTES || key.length !== ROOM_KEY_BYTES) {
    return null;
  }
  try {
    return sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(
      null,
      ciphertext,
      associatedData,
      nonce,
      key,
    );
  } catch {
    return null;
  }
}

export const DEVICE_PUBLIC_KEY_BYTES = 32;
export const DEVICE_SECRET_KEY_BYTES = 64;
export const SIGNATURE_BYTES = 64;
const USER_ID_HASH_BYTES = 12;
const AUTH_CONTEXT = 'coedit-auth-v1\n';

export interface DeviceKeyPair {
  readonly publicKey: Uint8Array;
  readonly secretKey: Uint8Array;
}

export function generateDeviceKeyPair(): DeviceKeyPair {
  requireReady();
  const pair = sodium.crypto_sign_keypair();
  return { publicKey: pair.publicKey, secretKey: pair.privateKey };
}

export function userIdFromPublicKey(publicKey: Uint8Array): string {
  requireReady();
  return toBase64Url(sodium.crypto_generichash(USER_ID_HASH_BYTES, publicKey, null));
}

export function authAudience(serverUrl: string): string {
  return new URL(serverUrl).origin;
}

function authMessage(audience: string, challenge: string): Uint8Array {
  return new TextEncoder().encode(`${AUTH_CONTEXT}${audience}\n${challenge}`);
}

export function signChallenge(
  secretKey: Uint8Array,
  audience: string,
  challenge: string,
): Uint8Array {
  requireReady();
  return sodium.crypto_sign_detached(authMessage(audience, challenge), secretKey);
}

export function verifyChallenge(
  publicKey: Uint8Array,
  audience: string,
  challenge: string,
  signature: Uint8Array,
): boolean {
  requireReady();
  if (publicKey.length !== DEVICE_PUBLIC_KEY_BYTES || signature.length !== SIGNATURE_BYTES) {
    return false;
  }
  try {
    return sodium.crypto_sign_verify_detached(
      signature,
      authMessage(audience, challenge),
      publicKey,
    );
  } catch {
    return false;
  }
}
