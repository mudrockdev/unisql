import { scrypt as scryptCb } from "crypto";

/** scrypt cost. Stored with each wrapped key, so it can be raised later without breaking old files. */
export interface ScryptParams {
  N: number;
  r: number;
  p: number;
}

export const DEFAULT_SCRYPT: ScryptParams = { N: 2 ** 17, r: 8, p: 1 };

export interface Sealed {
  nonce: Uint8Array;
  ciphertext: Uint8Array;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export class DecryptError extends Error {
  override name = "DecryptError";
  constructor() {
    super("could not decrypt: wrong key or damaged data");
  }
}

export function randomBytes(length: number): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(length));
}

/** A fresh 256-bit data key. */
export const generateDataKey = () => randomBytes(32);

async function aesKey(raw: Uint8Array): Promise<CryptoKey> {
  if (raw.length !== 32) throw new Error("AES-256 key must be 32 bytes");
  return crypto.subtle.importKey("raw", raw as BufferSource, "AES-GCM", false, [
    "encrypt",
    "decrypt",
  ]);
}

/** AES-256-GCM with a fresh 96-bit nonce. `aad` is authenticated but not encrypted. */
export async function seal(
  key: Uint8Array,
  plaintext: Uint8Array | string,
  aad: string,
): Promise<Sealed> {
  const nonce = randomBytes(12);
  const data =
    typeof plaintext === "string" ? encoder.encode(plaintext) : plaintext;
  const ciphertext = await crypto.subtle.encrypt(
    {
      name: "AES-GCM",
      iv: nonce as BufferSource,
      additionalData: encoder.encode(aad),
    },
    await aesKey(key),
    data as BufferSource,
  );
  return { nonce, ciphertext: new Uint8Array(ciphertext) };
}

export async function open(
  key: Uint8Array,
  sealed: Sealed,
  aad: string,
): Promise<Uint8Array> {
  try {
    const plain = await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: sealed.nonce as BufferSource,
        additionalData: encoder.encode(aad),
      },
      await aesKey(key),
      sealed.ciphertext as BufferSource,
    );
    return new Uint8Array(plain);
  } catch {
    throw new DecryptError();
  }
}

export const openText = async (key: Uint8Array, sealed: Sealed, aad: string) =>
  decoder.decode(await open(key, sealed, aad));

/** Key-encryption key from the master password. */
export function deriveKey(
  password: string,
  salt: Uint8Array,
  params: ScryptParams,
): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    scryptCb(
      password.normalize("NFC"),
      salt,
      32,
      { ...params, maxmem: 256 * params.N * params.r + 1024 * 1024 },
      (error, key) => (error ? reject(error) : resolve(new Uint8Array(key))),
    );
  });
}

/** `nonce ‖ ciphertext`, base64: for values that must be a single string (the OS keyring). */
export function packSealed(sealed: Sealed): string {
  const out = new Uint8Array(sealed.nonce.length + sealed.ciphertext.length);
  out.set(sealed.nonce);
  out.set(sealed.ciphertext, sealed.nonce.length);
  return out.toBase64();
}

export function unpackSealed(packed: string): Sealed {
  const bytes = Uint8Array.fromBase64(packed);
  if (bytes.length < 12 + 16) throw new DecryptError();
  return { nonce: bytes.slice(0, 12), ciphertext: bytes.slice(12) };
}
