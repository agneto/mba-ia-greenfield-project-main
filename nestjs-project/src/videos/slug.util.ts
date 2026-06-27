import * as crypto from 'crypto';

export function generateSlug(): string {
  return crypto.randomBytes(8).toString('base64url');
}
