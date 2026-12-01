import { timingSafeEqual } from 'node:crypto';

export function isAuthorized(header: string | undefined, token: string): boolean {
  if (token.length === 0) return false;
  const got = Buffer.from(header ?? '');
  const want = Buffer.from(`Bearer ${token}`);
  return got.length === want.length && timingSafeEqual(got, want);
}
