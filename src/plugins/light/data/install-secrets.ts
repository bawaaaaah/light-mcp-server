import { createCipheriv, createDecipheriv, randomBytes, scrypt } from "node:crypto";
import { z } from "zod";
import { say } from "../../../core/lang.js";

const format = "light-install-secrets-v1";
const saltBytes = 16;
const nonceBytes = 12;
const keyBytes = 32;
const tagBytes = 16;
const associatedData = Buffer.from(format);

const envelopeSchema = z.strictObject({
  format: z.literal(format),
  salt: z.string().regex(/^[0-9a-f]{32}$/),
  nonce: z.string().regex(/^[0-9a-f]{24}$/),
  tag: z.string().regex(/^[0-9a-f]{32}$/),
});

type SecretEnvelope = z.infer<typeof envelopeSchema>;

function deriveKey(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, keyBytes, (error, key) => error ? reject(error) : resolve(key));
  });
}

/** Encrypts each selected secret entry, so the archive can preview and select entries without decoding them. */
export async function encryptInstallSecret(bytes: Buffer, password: string, entry: string): Promise<Buffer> {
  const salt = randomBytes(saltBytes);
  const nonce = randomBytes(nonceBytes);
  const key = await deriveKey(password, salt);
  try {
    const cipher = createCipheriv("aes-256-gcm", key, nonce, { authTagLength: tagBytes });
    cipher.setAAD(Buffer.concat([associatedData, Buffer.from([0]), Buffer.from(entry)]));
    const ciphertext = Buffer.concat([cipher.update(bytes), cipher.final()]);
    const envelope: SecretEnvelope = {
      format,
      salt: salt.toString("hex"),
      nonce: nonce.toString("hex"),
      tag: cipher.getAuthTag().toString("hex"),
    };
    return Buffer.concat([Buffer.from(JSON.stringify(envelope) + "\n"), ciphertext]);
  } finally {
    key.fill(0);
  }
}

export async function decryptInstallSecret(bytes: Buffer, password: string, entry: string): Promise<Buffer> {
  const header = bytes.subarray(0, 256);
  const separator = header.indexOf(10);
  try {
    if (separator < 0) {
      throw new Error("Missing secrets header");
    }
    const envelope = envelopeSchema.parse(JSON.parse(header.subarray(0, separator).toString("utf8")));
    const key = await deriveKey(password, Buffer.from(envelope.salt, "hex"));
    try {
      const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(envelope.nonce, "hex"), { authTagLength: tagBytes });
      decipher.setAAD(Buffer.concat([associatedData, Buffer.from([0]), Buffer.from(entry)]));
      decipher.setAuthTag(Buffer.from(envelope.tag, "hex"));
      return Buffer.concat([decipher.update(bytes.subarray(separator + 1)), decipher.final()]);
    } finally {
      key.fill(0);
    }
  } catch {
    throw new Error(say("Mot de passe incorrect ou secrets de l’archive endommagés", "Incorrect password or damaged archive secrets"));
  }
}
