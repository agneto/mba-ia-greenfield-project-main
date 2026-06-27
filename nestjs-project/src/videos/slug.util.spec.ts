import { generateSlug } from './slug.util';

describe('generateSlug', () => {
  it('returns a string of exactly 11 characters', () => {
    expect(generateSlug()).toHaveLength(11);
  });

  it('returns URL-safe characters (base64url)', () => {
    for (let i = 0; i < 20; i++) {
      expect(generateSlug()).toMatch(/^[A-Za-z0-9_-]+$/);
    }
  });

  it('returns a different value on each call', () => {
    const slugs = new Set(Array.from({ length: 20 }, generateSlug));
    expect(slugs.size).toBeGreaterThan(1);
  });
});
