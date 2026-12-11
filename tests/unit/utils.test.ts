import { describe, expect, it } from 'vitest';
import { csvCell, csvRow } from '../../src/utils/csv';
import { diff } from '../../src/utils/diff';
import { booleanQuery, listQuerySchema, paging, paginated } from '../../src/utils/pagination';
import { passwordSchema, hashPassword, verifyPassword } from '../../src/utils/password';
import { generateToken, safeEqual, sha256 } from '../../src/utils/crypto';
import { toTree, wouldCreateCycle } from '../../src/utils/tree';

describe('tree', () => {
  // a ─ b ─ c,  d
  const parentOf = new Map<string, string | null>([
    ['a', null],
    ['b', 'a'],
    ['c', 'b'],
    ['d', null],
  ]);

  it('detects moving a node under itself or a descendant', () => {
    expect(wouldCreateCycle(parentOf, 'a', 'a')).toBe(true);
    expect(wouldCreateCycle(parentOf, 'a', 'c')).toBe(true);
    expect(wouldCreateCycle(parentOf, 'b', 'c')).toBe(true);
  });

  it('allows moves that keep the tree acyclic', () => {
    expect(wouldCreateCycle(parentOf, 'c', 'a')).toBe(false);
    expect(wouldCreateCycle(parentOf, 'a', 'd')).toBe(false);
    expect(wouldCreateCycle(parentOf, 'b', null)).toBe(false);
  });

  it('refuses when the existing data already contains a loop', () => {
    const broken = new Map<string, string | null>([
      ['x', 'y'],
      ['y', 'x'],
    ]);
    expect(wouldCreateCycle(broken, 'z', 'x')).toBe(true);
  });

  it('assembles a tree of any depth and drops orphans', () => {
    const tree = toTree([
      { id: 'a', parentId: null },
      { id: 'b', parentId: 'a' },
      { id: 'c', parentId: 'b' },
      { id: 'orphan', parentId: 'missing' },
      { id: 'd', parentId: null },
    ]);
    expect(tree.map((n) => n.id)).toEqual(['a', 'd']);
    expect(tree[0]!.children[0]!.id).toBe('b');
    expect((tree[0]!.children[0]!.children[0] as { id: string }).id).toBe('c');
  });
});

describe('diff', () => {
  it('returns only changed fields, ignoring undefined', () => {
    const r = diff({ name: 'A', description: 'x', sortOrder: 1 }, { name: 'B', description: 'x', sortOrder: undefined });
    expect(r).toEqual({ oldValues: { name: 'A' }, newValues: { name: 'B' }, changed: true });
  });

  it('compares dates by value', () => {
    const d = new Date('2026-01-01T00:00:00Z');
    expect(diff({ at: d }, { at: new Date(d.getTime()) }).changed).toBe(false);
    expect(diff({ at: d }, { at: new Date(d.getTime() + 1) }).changed).toBe(true);
  });

  it('records a change to null', () => {
    expect(diff({ phone: '123' as string | null }, { phone: null }).newValues).toEqual({ phone: null });
  });
});

describe('csv', () => {
  it('quotes commas, quotes and line breaks', () => {
    expect(csvCell('a,b')).toBe('"a,b"');
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell('line1\nline2')).toBe('"line1\nline2"');
  });

  it('neutralises spreadsheet formulas', () => {
    expect(csvCell('=HYPERLINK("http://evil")')).toBe(`"'=HYPERLINK(""http://evil"")"`);
    expect(csvCell('+1')).toBe("'+1");
    expect(csvCell('-2')).toBe("'-2");
    expect(csvCell('@SUM(A1)')).toBe("'@SUM(A1)");
  });

  it('formats null, dates and objects', () => {
    expect(csvCell(null)).toBe('');
    expect(csvCell(undefined)).toBe('');
    expect(csvCell(new Date('2026-12-08T00:00:00Z'))).toBe('2026-12-08T00:00:00.000Z');
    expect(csvCell({ a: 1 })).toBe('"{""a"":1}"');
    expect(csvRow(['x', 1, null])).toBe('x,1,\r\n');
  });
});

describe('pagination', () => {
  const schema = listQuerySchema(['name', 'createdAt'] as const, 'name', { status: booleanQuery.optional() });

  it('applies defaults', () => {
    expect(schema.parse({})).toEqual({ page: 1, limit: 10, search: undefined, sortBy: 'name', sortOrder: 'desc' });
  });

  it('coerces query strings and whitelists sort fields', () => {
    expect(schema.parse({ page: '3', limit: '50', sortBy: 'createdAt', status: 'true' })).toMatchObject({ page: 3, limit: 50, status: true });
    expect(schema.safeParse({ sortBy: 'passwordHash' }).success).toBe(false);
    expect(schema.safeParse({ limit: '101' }).success).toBe(false);
    expect(schema.safeParse({ page: '0' }).success).toBe(false);
  });

  it('treats an empty search as no search', () => {
    expect(schema.parse({ search: '   ' }).search).toBeUndefined();
  });

  it('computes skip/take and meta', () => {
    expect(paging(3, 20)).toEqual({ skip: 40, take: 20 });
    expect(paginated(['a'], 41, 3, 20).meta).toMatchObject({ page: 3, limit: 20, total: 41, totalPages: 3 });
    expect(paginated([], 0, 1, 10).meta.totalPages).toBe(1); // never 0, so page 1 is always valid
  });
});

describe('password', () => {
  it('enforces the password policy', () => {
    expect(passwordSchema.safeParse('Str0ng#Pass').success).toBe(true);
    expect(passwordSchema.safeParse('Aa1!aaaa').success).toBe(true); // exactly 8 with every class
    for (const weak of ['alllowercase1!', 'ALLUPPERCASE1!', 'NoDigits!!', 'NoSymbol123', 'Sh0rt!', `Aa1!${'a'.repeat(125)}`]) {
      expect(passwordSchema.safeParse(weak).success, weak).toBe(false);
    }
  });

  it('hashes with bcrypt and verifies', async () => {
    const hash = await hashPassword('Str0ng#Pass');
    expect(hash).toMatch(/^\$2[aby]\$/);
    expect(await verifyPassword('Str0ng#Pass', hash)).toBe(true);
    expect(await verifyPassword('wrong', hash)).toBe(false);
  });
});

describe('crypto', () => {
  it('generates unique url-safe tokens', () => {
    const a = generateToken();
    expect(a).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(a).not.toBe(generateToken());
  });

  it('hashes deterministically and compares in constant time', () => {
    expect(sha256('x')).toBe(sha256('x'));
    expect(sha256('x')).toHaveLength(64);
    expect(safeEqual('abc', 'abc')).toBe(true);
    expect(safeEqual('abc', 'abd')).toBe(false);
    expect(safeEqual('abc', 'abcd')).toBe(false);
  });
});
