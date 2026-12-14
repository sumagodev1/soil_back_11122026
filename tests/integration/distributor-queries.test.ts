import { describe, expect, it } from 'vitest';
import { api, bearer, createUser, P, prisma, superAdmin, uid, type Session } from '../helpers/api';

/** Step 15: Distributor queries (Distributor app D13.4–D13.7; Admin Panel Distributor Queries). */

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const PDF = Buffer.from('%PDF-1.4\n%test\n');
const mobile = () => `9${String(Math.floor(Math.random() * 1e9)).padStart(9, '2')}`;
/** IST date `n` days from today (YYYY-MM-DD). */
const day = (n = 0) => new Date(Date.now() + 330 * 60_000 + n * 86_400_000).toISOString().slice(0, 10);

type Data = { id: string; [k: string]: unknown };
type Method = 'get' | 'post' | 'put' | 'patch';

async function call(method: Method, path: string, body?: unknown, s?: Session) {
  const token = (s ?? (await superAdmin())).token;
  const r = api()[method](`${P}${path}`).set(bearer(token));
  return body === undefined ? r : r.send(body as object);
}
async function ok<T = Data>(path: string, body: unknown, s?: Session): Promise<T> {
  const res = await call('post', path, body, s);
  if (res.status !== 201) throw new Error(`POST ${path}: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body.data as T;
}
async function get<T = Data>(path: string, s?: Session): Promise<T> {
  const res = await call('get', path, undefined, s);
  if (res.status !== 200) throw new Error(`GET ${path}: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body.data as T;
}
async function upload(s: Session, fileName = 'a.pdf', mimeType = 'application/pdf', bytes: Buffer = PDF) {
  const pre = await api()
    .post(`${P}/uploads/presign`)
    .set(bearer(s.token))
    .send({ purpose: 'QUERY_ATTACHMENT', fileName, mimeType, sizeBytes: bytes.length });
  expect(pre.status, JSON.stringify(pre.body)).toBe(200);
  expect((await api().put(new URL(pre.body.data.uploadUrl).pathname).set('Content-Type', mimeType).send(bytes)).status).toBe(200);
  return pre.body.data.fileKey as string;
}
const notes = (userId: string, type: string) => prisma.notification.findMany({ where: { userId, type }, orderBy: { createdAt: 'asc' } });

// ── Shared fixtures: one tier for the whole file ────────────────────────────
async function makeEnv() {
  const s = uid();
  const state = await ok('/locations', { level: 'STATE', name: `QState ${s}` });
  const district = await ok('/locations', { parentId: state.id, level: 'DISTRICT', name: `QDistrict ${s}` });
  const tier = await ok('/tiers', { code: `QTOP_${s.toUpperCase()}`, name: `QTop ${s}`, areaLevel: 'DISTRICT' });
  const categories = await prisma.masterValue.findMany({
    where: { type: 'distributor_query_category', isActive: true },
    orderBy: { sortOrder: 'asc' },
  });
  const payment = categories.find((c) => c.name === 'Payment')!;
  const order = categories.find((c) => c.name === 'Order')!;
  return { district, tier, categories, payment, order };
}
let envPromise: ReturnType<typeof makeEnv> | undefined;
const env = () => (envPromise ??= makeEnv());

/** A distributor (not approved) with an app login. */
async function distributor() {
  const e = await env();
  const businessName = `Green Agro ${uid()}`;
  const profile = await ok<{ id: string; code: string; mobile: string }>('/distributors', {
    businessName,
    ownerName: 'Sunil More',
    mobile: mobile(),
    tierId: e.tier.id,
    areaIds: [e.district.id],
  });
  const role = await prisma.role.findUniqueOrThrow({ where: { code: 'DISTRIBUTOR' } });
  const session = await createUser(null, { roleIds: [role.id] });
  const userId = (await prisma.user.findFirstOrThrow({ where: { email: session.user.email } })).id;
  expect((await call('put', `/distributors/${profile.id}/user`, { userId })).status).toBe(200);
  return { profile, session, userId, businessName };
}
type Dist = Awaited<ReturnType<typeof distributor>>;

async function raised(d: Dist, extra: Record<string, unknown> = {}) {
  const e = await env();
  return ok<{ queryId: string; queryNo: string; status: string; createdAt: string }>(
    '/distributor/queries',
    {
      categoryId: e.payment.id,
      subject: 'Invoice PDF does not open',
      description: 'The invoice PDF of my last order does not open.',
      ...extra,
    },
    d.session,
  );
}

describe('Distributor app: queries', () => {
  it('options, raise (number, attachment, admins told), list, detail, follow-up; own queries only', async () => {
    const e = await env();
    const d = await distributor();
    const other = await distributor();
    const lister = await createUser({ 'distributor_queries:list': 'ALL', 'distributor_queries:view': 'ALL' });
    const ownLister = await createUser({ 'distributor_queries:list': 'OWN' });

    const opts = await get<{ categories: { id: string; name: string }[] }>('/distributor/query-options', d.session);
    expect(opts.categories.map((c) => c.name)).toEqual(
      expect.arrayContaining(['Order', 'Payment', 'Product', 'Account & Profile', 'App Issue', 'Other']),
    );
    expect((await call('get', '/distributor/query-options')).status).toBe(403); // admin without a distributor profile

    // Validation.
    const bad = await call(
      'post',
      '/distributor/queries',
      { categoryId: e.district.id, subject: 'Invoice', description: 'Long enough text.' },
      d.session,
    );
    expect(bad.status).toBe(422);
    expect(bad.body.error.details[0]).toMatchObject({ field: 'body.categoryId' });
    expect(
      (await call('post', '/distributor/queries', { categoryId: e.payment.id, subject: 'Hi', description: 'Long enough text.' }, d.session))
        .status,
    ).toBe(422);
    expect(
      (await call('post', '/distributor/queries', { categoryId: e.payment.id, subject: 'Hello', description: 'short' }, d.session)).status,
    ).toBe(422);

    // Raise with a PDF attachment.
    const file = await upload(d.session);
    const q = await raised(d, { attachmentFileKey: file });
    expect(q.status).toBe('OPEN');
    expect(q.queryNo).toMatch(new RegExp(`^QRY-${day().replace(/-/g, '')}-\\d{4}$`));
    const q2 = await raised(d, { categoryId: e.order.id, subject: 'Order not delivered' });
    expect(Number(q2.queryNo.slice(-4))).toBeGreaterThan(Number(q.queryNo.slice(-4)));
    expect(await prisma.auditLog.count({ where: { action: 'DISTRIBUTOR_QUERY_CREATED', entityId: q.queryId } })).toBe(1);

    // Admins told (ALL listers, Super Admins; not an OWN lister who did not create the distributor).
    const told = (await notes(lister.user.id, 'DISTRIBUTOR_QUERY_ADMIN')).find((n) => n.message.includes(q.queryNo))!;
    expect(told).toMatchObject({ title: `New query: ${q.queryNo}`, message: `${d.businessName}: New query on query ${q.queryNo}.` });
    expect(told.deepLink).toEqual({ screen: 'DISTRIBUTOR_QUERY', params: { queryId: q.queryId } });
    expect((await notes((await superAdmin()).user.id, 'DISTRIBUTOR_QUERY_ADMIN')).some((n) => n.message.includes(q.queryNo))).toBe(true);
    expect(await notes(ownLister.user.id, 'DISTRIBUTOR_QUERY_ADMIN')).toHaveLength(0);

    // List (newest first) with a status filter.
    const list = await call('get', '/distributor/queries', undefined, d.session);
    expect(list.status).toBe(200);
    expect(list.body.data.map((x: { queryId: string }) => x.queryId)).toEqual([q2.queryId, q.queryId]);
    expect(list.body.data[1]).toEqual({
      queryId: q.queryId,
      queryNo: q.queryNo,
      subject: 'Invoice PDF does not open',
      category: 'Payment',
      status: 'OPEN',
      lastUpdatedAt: expect.any(String),
    });
    expect(list.body.meta).toMatchObject({ total: 2, limit: 20 });
    expect((await call('get', '/distributor/queries?status=CLOSED', undefined, d.session)).body.data).toEqual([]);
    expect((await call('get', '/distributor/queries?status=NOPE', undefined, d.session)).status).toBe(422);
    expect((await call('get', '/distributor/queries', undefined, other.session)).body.data).toEqual([]);

    // Detail: description separate; the attachment opens for the distributor and query viewers only.
    const detail = await get<Record<string, unknown>>(`/distributor/queries/${q.queryId}`, d.session);
    expect(detail).toMatchObject({
      queryId: q.queryId,
      category: 'Payment',
      description: 'The invoice PDF of my last order does not open.',
      status: 'OPEN',
      attachment: { fileKey: file, fileName: 'a.pdf' },
      messages: [],
      canFollowUp: true,
    });
    expect((await call('get', `/distributor/queries/${q.queryId}`, undefined, other.session)).status).toBe(404);
    const url = (s: Session) => call('get', `/files/url?fileKey=${encodeURIComponent(file)}`, undefined, s);
    expect((await url(d.session)).status).toBe(200);
    expect((await url(lister)).status).toBe(200);
    expect((await url(other.session)).status).toBe(404);
    expect((await url(ownLister)).status).toBe(404);

    // Follow-up: OPEN, admins told ("Follow-up"); another distributor cannot.
    const img = await upload(d.session, 'shot.png', 'image/png', PNG);
    const fu = await call(
      'post',
      `/distributor/queries/${q.queryId}/messages`,
      { message: 'Still not opening.', attachmentFileKey: img },
      d.session,
    );
    expect(fu.status).toBe(201);
    expect(fu.body.data).toEqual({
      queryId: q.queryId,
      status: 'OPEN',
      message: {
        senderType: 'DISTRIBUTOR',
        message: 'Still not opening.',
        attachment: { fileKey: img, fileName: 'shot.png' },
        at: expect.any(String),
      },
    });
    expect((await notes(lister.user.id, 'DISTRIBUTOR_QUERY_ADMIN')).some((n) => n.title === `Follow-up: ${q.queryNo}`)).toBe(true);
    expect((await call('post', `/distributor/queries/${q.queryId}/messages`, { message: 'Me too' }, other.session)).status).toBe(404);
    expect((await call('post', `/distributor/queries/${q.queryId}/messages`, { message: '' }, d.session)).status).toBe(422);
    expect(await prisma.auditLog.count({ where: { action: 'DISTRIBUTOR_QUERY_FOLLOWED_UP', entityId: q.queryId } })).toBe(1);

    // Not for users without the DISTRIBUTOR role.
    expect((await call('get', '/distributor/queries', undefined, lister)).status).toBe(403);
  });
});

describe('Admin Panel: Distributor Queries', () => {
  it('list / counts / detail, reply → REPLIED (distributor told), follow-up → OPEN, close (told), CLOSED blocks both sides', async () => {
    const e = await env();
    const d = await distributor();
    const agent = await createUser({
      'distributor_queries:list': 'ALL',
      'distributor_queries:view': 'ALL',
      'distributor_queries:create': 'ALL',
      'distributor_queries:edit': 'ALL',
    });
    const q = await raised(d);
    const id = q.queryId;
    const list = async (qs: string, s?: Session) => (await call('get', `/distributor-queries?limit=100&${qs}`, undefined, s)).body.data;

    const rows = await list(`distributorId=${d.profile.id}`, agent);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id,
      queryNo: q.queryNo,
      distributor: {
        id: d.profile.id,
        code: d.profile.code,
        businessName: d.businessName,
        tier: expect.any(String),
        mobile: d.profile.mobile,
      },
      category: { id: e.payment.id, name: 'Payment' },
      subject: 'Invoice PDF does not open',
      status: 'OPEN',
      messageCount: 0,
      lastMessageBy: 'DISTRIBUTOR',
      closedAt: null,
    });
    expect((await list(`search=${q.queryNo}`, agent)).map((x: Data) => x.id)).toEqual([id]);
    expect((await list(`search=${encodeURIComponent(d.businessName)}`, agent)).map((x: Data) => x.id)).toEqual([id]);
    expect(await list(`distributorId=${d.profile.id}&categoryId=${e.order.id}`, agent)).toEqual([]);
    expect(await list(`distributorId=${d.profile.id}&from=${day()}&to=${day()}`, agent)).toHaveLength(1);
    expect(await list(`distributorId=${d.profile.id}&from=${day(1)}`, agent)).toHaveLength(0);
    expect((await call('get', `/distributor-queries?from=${day(1)}&to=${day()}`, undefined, agent)).status).toBe(422);

    // Reply: validation, attachment, REPLIED, distributor told.
    const short = await call('post', `/distributor-queries/${id}/messages`, { body: 'Too short' }, agent);
    expect(short.status).toBe(422);
    expect(short.body.error.details[0].field).toBe('body.body');
    const file = await upload(agent);
    const reply = await call(
      'post',
      `/distributor-queries/${id}/messages`,
      { body: 'The PDF has been regenerated. Please try again.', attachmentFileKey: file },
      agent,
    );
    expect(reply.status).toBe(201);
    expect(reply.body.data).toMatchObject({
      senderKind: 'ADMIN',
      author: { id: agent.user.id },
      body: 'The PDF has been regenerated. Please try again.',
      attachment: { key: file, fileName: 'a.pdf' },
    });
    const replied = await notes(d.userId, 'QUERY_REPLIED');
    expect(replied).toHaveLength(1);
    expect(replied[0]).toMatchObject({ title: `Reply on query ${q.queryNo}` });
    expect(replied[0]!.deepLink).toEqual({ screen: 'QUERY_DETAILS', params: { queryId: id } });
    expect(await prisma.distributorQuery.findUniqueOrThrow({ where: { id } })).toMatchObject({ status: 'REPLIED', lastMessageBy: 'ADMIN' });
    expect((await call('get', `/files/url?fileKey=${encodeURIComponent(file)}`, undefined, d.session)).status).toBe(200);
    expect(await list(`distributorId=${d.profile.id}`, agent)).toHaveLength(1); // default OPEN,REPLIED

    // The distributor sees ADMIN; follows up → OPEN.
    const view = await get<{ status: string; messages: { senderType: string; attachment: unknown }[] }>(
      `/distributor/queries/${id}`,
      d.session,
    );
    expect(view.status).toBe('REPLIED');
    expect(view.messages).toEqual([
      {
        senderType: 'ADMIN',
        message: 'The PDF has been regenerated. Please try again.',
        attachment: { fileKey: file, fileName: 'a.pdf' },
        at: expect.any(String),
      },
    ]);
    expect((await call('post', `/distributor/queries/${id}/messages`, { message: 'Works now, thanks' }, d.session)).status).toBe(201);
    expect(await prisma.distributorQuery.findUniqueOrThrow({ where: { id } })).toMatchObject({
      status: 'OPEN',
      lastMessageBy: 'DISTRIBUTOR',
    });
    expect(await get('/distributor-queries/counts', agent)).toEqual(
      expect.objectContaining({ open: expect.any(Number), replied: expect.any(Number), closed: expect.any(Number) }),
    );

    // Close: reason, told, then both sides blocked. The distributor's "last update" moves with the close.
    await prisma.distributorQuery.update({ where: { id }, data: { lastMessageAt: new Date(Date.now() - 3 * 86_400_000) } });
    const beforeClose = Date.now() - 1000;
    const closed = await call('post', `/distributor-queries/${id}/close`, { reason: 'Resolved by phone' }, agent);
    expect(closed.status).toBe(200);
    expect(closed.body.data).toMatchObject({
      status: 'CLOSED',
      closeReason: 'Resolved by phone',
      closedBy: { id: agent.user.id },
      closedAt: expect.any(String),
    });
    expect(closed.body.data.messages.map((m: { senderKind: string }) => m.senderKind)).toEqual(['ADMIN', 'DISTRIBUTOR']);
    expect(await notes(d.userId, 'QUERY_CLOSED')).toHaveLength(1);
    expect((await call('post', `/distributor-queries/${id}/close`, {}, agent)).status).toBe(409);
    expect((await call('post', `/distributor-queries/${id}/messages`, { body: 'One more thing to add.' }, agent)).status).toBe(409);
    const late = await call('post', `/distributor/queries/${id}/messages`, { message: 'Hello?' }, d.session);
    expect(late.status).toBe(409);
    expect(late.body.error.message).toBe('This query is closed. Please raise a new query.');
    expect((await get<{ canFollowUp: boolean }>(`/distributor/queries/${id}`, d.session)).canFollowUp).toBe(false);
    const own = (await call('get', '/distributor/queries', undefined, d.session)).body.data.find(
      (x: { queryId: string }) => x.queryId === id,
    );
    expect(own.status).toBe('CLOSED');
    expect(new Date(own.lastUpdatedAt).getTime()).toBeGreaterThanOrEqual(beforeClose);
    expect(await list(`distributorId=${d.profile.id}`, agent)).toEqual([]);
    expect((await list(`distributorId=${d.profile.id}&status=CLOSED`, agent)).map((x: Data) => x.id)).toEqual([id]);
    for (const a of ['DISTRIBUTOR_QUERY_REPLIED', 'DISTRIBUTOR_QUERY_CLOSED'])
      expect(await prisma.auditLog.count({ where: { action: a, entityId: id, actorId: agent.user.id } })).toBe(1);
  });

  it('admin list: newest query first by default; sortBy / sortOrder still apply', async () => {
    const d = await distributor();
    const first = await raised(d, { subject: 'First query' });
    const second = await raised(d, { subject: 'Second query' });
    const ids = async (qs: string) =>
      (await get<Data[]>(`/distributor-queries?limit=100&distributorId=${d.profile.id}${qs}`)).map((x) => x.id);
    expect(await ids('')).toEqual([second.queryId, first.queryId]);
    expect(await ids('&sortBy=createdAt&sortOrder=asc')).toEqual([first.queryId, second.queryId]);
  });

  it('permissions and OWN scope (distributors you created); deleted distributors are left out', async () => {
    const d = await distributor();
    const mine = await distributor();
    const owner = await createUser({
      'distributor_queries:list': 'OWN',
      'distributor_queries:view': 'OWN',
      'distributor_queries:create': 'OWN',
      'distributor_queries:edit': 'OWN',
    });
    // Alerts deep-link to the query: list without view, or view OWN on someone else's distributor, gets nothing.
    const listOnly = await createUser({ 'distributor_queries:list': 'ALL' });
    const splitScope = await createUser({ 'distributor_queries:list': 'ALL', 'distributor_queries:view': 'OWN' });
    await prisma.distributorProfile.update({ where: { id: mine.profile.id }, data: { createdById: owner.user.id } });
    const a = await raised(d);
    const m = await raised(mine);
    expect((await notes(owner.user.id, 'DISTRIBUTOR_QUERY_ADMIN')).some((n) => n.message.includes(m.queryNo))).toBe(true);
    expect((await notes(owner.user.id, 'DISTRIBUTOR_QUERY_ADMIN')).some((n) => n.message.includes(a.queryNo))).toBe(false);
    for (const u of [listOnly, splitScope]) expect(await notes(u.user.id, 'DISTRIBUTOR_QUERY_ADMIN')).toHaveLength(0);

    // Reply / close also need view scope on the query (403 as on GET /:id); nothing is stored.
    const actViewOwn = await createUser({
      'distributor_queries:create': 'ALL',
      'distributor_queries:edit': 'ALL',
      'distributor_queries:view': 'OWN',
    });
    const actOnly = await createUser({ 'distributor_queries:create': 'ALL', 'distributor_queries:edit': 'ALL' });
    for (const u of [actViewOwn, actOnly]) {
      expect((await call('post', `/distributor-queries/${a.queryId}/messages`, { body: 'Replying without view.' }, u)).status).toBe(403);
      expect((await call('post', `/distributor-queries/${a.queryId}/close`, {}, u)).status).toBe(403);
    }
    expect(await prisma.distributorQueryMessage.count({ where: { queryId: a.queryId } })).toBe(0);
    expect((await prisma.distributorQuery.findUniqueOrThrow({ where: { id: a.queryId } })).status).toBe('OPEN');
    expect(await notes(d.userId, 'QUERY_REPLIED')).toHaveLength(0);

    const ids = (await call('get', '/distributor-queries?limit=100', undefined, owner)).body.data.map((x: Data) => x.id);
    expect(ids).toEqual([m.queryId]);
    expect(await get('/distributor-queries/counts', owner)).toEqual({ open: 1, replied: 0, closed: 0 });
    expect((await call('get', `/distributor-queries/${a.queryId}`, undefined, owner)).status).toBe(403);
    expect((await call('post', `/distributor-queries/${a.queryId}/messages`, { body: 'Not yours to answer.' }, owner)).status).toBe(403);
    expect((await call('post', `/distributor-queries/${a.queryId}/close`, {}, owner)).status).toBe(403);
    expect((await call('get', `/distributor-queries/${m.queryId}`, undefined, owner)).status).toBe(200);

    const viewer = await createUser({ 'distributor_queries:list': 'ALL', 'distributor_queries:view': 'ALL' });
    expect((await call('post', `/distributor-queries/${a.queryId}/messages`, { body: 'I cannot reply here.' }, viewer)).status).toBe(403);
    expect((await call('post', `/distributor-queries/${a.queryId}/close`, {}, viewer)).status).toBe(403);
    const nobody = await createUser({ 'farmers:list': 'ALL' });
    expect((await call('get', '/distributor-queries', undefined, nobody)).status).toBe(403);
    expect((await call('get', '/distributor-queries/counts', undefined, nobody)).status).toBe(403);
    expect((await call('get', '/distributor-queries/00000000-0000-4000-8000-000000000000', undefined, viewer)).status).toBe(404);

    await prisma.distributorProfile.update({ where: { id: mine.profile.id }, data: { deletedAt: new Date() } });
    try {
      expect((await call('get', '/distributor-queries?limit=100', undefined, owner)).body.data).toEqual([]);
      expect((await call('get', `/distributor-queries/${m.queryId}`)).status).toBe(404);
    } finally {
      await prisma.distributorProfile.update({ where: { id: mine.profile.id }, data: { deletedAt: null } });
    }
  }, 120_000);
});
