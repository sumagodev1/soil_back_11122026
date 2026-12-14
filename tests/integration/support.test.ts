import { afterAll, describe, expect, it } from 'vitest';
import { autoCloseResolvedTickets, runSupportJobs } from '../../src/modules/support/support.jobs';
import type { AccessContext } from '../../src/shared/access';
import { filesService } from '../../src/modules/files/files.service';
import { recipients } from '../../src/modules/support/support.recipients';
import { api, bearer, createRole, createUser, P, prisma, superAdmin, uid, type Session } from '../helpers/api';

/**
 * Step 15: farmer support tickets (Farmer App Help & Support), the Admin Panel's Support Tickets and Repeated
 * Complaints, ticket type rules, the farmer record's Support tab, the auto-close job and the Admin Panel inbox.
 */

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const M4A = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypM4A \0\0\0\0', 'latin1')]);
const mobile = () => `7${String(Math.floor(Math.random() * 1e9)).padStart(9, '0')}`;
/** IST date `n` days from today (YYYY-MM-DD). */
const day = (n = 0) => new Date(Date.now() + 330 * 60_000 + n * 86_400_000).toISOString().slice(0, 10);
const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000);

type Data = { id: string; [k: string]: unknown };
type Method = 'get' | 'post' | 'put' | 'patch' | 'delete';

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
async function upload(
  purpose: string,
  s: Session,
  file: { name: string; mime: string; bytes: Buffer } = { name: 'p.png', mime: 'image/png', bytes: PNG },
) {
  const pre = await api()
    .post(`${P}/uploads/presign`)
    .set(bearer(s.token))
    .send({ purpose, fileName: file.name, mimeType: file.mime, sizeBytes: file.bytes.length });
  expect(pre.status, JSON.stringify(pre.body)).toBe(200);
  expect((await api().put(new URL(pre.body.data.uploadUrl).pathname).set('Content-Type', file.mime).send(file.bytes)).status).toBe(200);
  return pre.body.data.fileKey as string;
}
async function roleUser(code: 'FARMER' | 'OFFICER') {
  const role = await prisma.role.findUniqueOrThrow({ where: { code } });
  const session = await createUser(null, { roleIds: [role.id] });
  const userId = (await prisma.user.findFirstOrThrow({ where: { email: session.user.email } })).id;
  return { session, userId };
}
async function setting(key: string, value: unknown) {
  const res = await call('put', `/settings/${key}`, { value });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}
const notes = (userId: string, type: string) => prisma.notification.findMany({ where: { userId, type }, orderBy: { createdAt: 'asc' } });

const ALL = {
  'support_tickets:list': 'ALL',
  'support_tickets:view': 'ALL',
  'support_tickets:create': 'ALL',
  'support_tickets:edit': 'ALL',
} as const;

// ── Shared fixtures (once per file) ─────────────────────────────────────────
async function makeCtx() {
  const s = uid();
  const state = await ok('/locations', { level: 'STATE', name: `TState ${s}` });
  const district = await ok('/locations', { parentId: state.id, level: 'DISTRICT', name: `TDistrict ${s}` });
  const taluka = await ok('/locations', { parentId: district.id, level: 'TALUKA', name: `TTaluka ${s}` });
  const village = await ok('/locations', { parentId: taluka.id, level: 'VILLAGE', name: `TVillage ${s}` });
  const officer = await ok('/officers', {
    employeeId: `EMP-${uid()}`,
    photoKey: await upload('OFFICER_PHOTO', await superAdmin()),
    dateOfBirth: '1988-02-02',
    address: 'Main Road, Pune 411001',
    firstName: 'Ravi',
    lastName: 'Patil',
    mobile: mobile(),
    districtIds: [district.id],
  });
  const officerUser = await roleUser('OFFICER');
  expect((await call('put', `/officers/${officer.id}/user`, { userId: officerUser.userId })).status).toBe(200);
  const complaint = await ok('/masters/complaint_type', { name: `Quality ${s}` });
  const complaint2 = await ok('/masters/complaint_type', { name: `Dealer ${s}` });
  const query = await ok('/masters/query_type', { name: `General ${s}` });
  const scheduleQuery = await ok('/masters/query_type', { name: `Sched ${s}` });
  const cropQuery = await ok('/masters/query_type', { name: `Disease ${s}` });
  const rules = await call('put', '/support-ticket-types', {
    rules: [
      { typeId: scheduleQuery.id, route: 'OFFICER', photoRequired: false },
      { typeId: cropQuery.id, route: 'CROP_EXPERT', photoRequired: true },
    ],
  });
  expect(rules.status, JSON.stringify(rules.body)).toBe(200);
  const season = await ok('/masters/season', { name: `Kharif ${s}` });
  const acre = await prisma.masterValue.findFirstOrThrow({ where: { type: 'land_unit', name: 'Acre' } });
  const crop = await ok('/crops', { name: `TCrop ${s}` });
  return { district, village, officer, officerUser, complaint, complaint2, query, scheduleQuery, cropQuery, season, acre, crop };
}
let ctxPromise: ReturnType<typeof makeCtx> | undefined;
const ctx = () => (ctxPromise ??= makeCtx());

/** A farmer profile (with the Officer by default) linked to a signed-in FARMER user. */
async function appFarmer(opts: { officerId?: string | null } = {}) {
  const c = await ctx();
  const u = await roleUser('FARMER');
  const officerId = opts.officerId === undefined ? c.officer.id : opts.officerId;
  const lastName = `F${uid()}`;
  const f = await ok('/farmers', {
    firstName: 'Sita',
    lastName,
    mobile: mobile(),
    villageId: c.village.id,
    ...(officerId ? { officerId } : {}),
  });
  expect((await call('put', `/farmers/${f.id}/user`, { userId: u.userId })).status).toBe(200);
  return { id: f.id, code: f.code as string, name: `Sita ${lastName}`, session: u.session, userId: u.userId };
}
type AppFarmer = Awaited<ReturnType<typeof appFarmer>>;

async function plantation(f: AppFarmer) {
  const c = await ctx();
  const farm = await ok('/farmer/farms', { name: `Farm ${uid()}`, totalArea: 10, areaUnitId: c.acre.id }, f.session);
  const photo = await upload('PLANTATION_PHOTO', f.session);
  const p = await ok<{ plantationId: string }>(
    '/farmer/plantations',
    { farmId: farm.id, cropId: c.crop.id, seasonId: c.season.id, plantationDate: day(-5), area: 1, photoFileKeys: [photo] },
    f.session,
  );
  return { id: p.plantationId, farmName: farm.name as string };
}

const raise = (f: AppFarmer, body: Record<string, unknown>) =>
  call('post', '/farmer/tickets', { subject: 'Problem in my field', description: 'Please help me with this problem.', ...body }, f.session);
async function raised(f: AppFarmer, body: Record<string, unknown>) {
  const res = await raise(f, body);
  if (res.status !== 201) throw new Error(`raise: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body.data as { ticketId: string; ticketNo: string; status: string };
}
const complaint = async (f: AppFarmer, typeId?: string) =>
  raised(f, { requestType: 'COMPLAINT', typeId: typeId ?? (await ctx()).complaint.id });

afterAll(async () => {
  // Leave the settings as the other test files expect them.
  await setting('support.voiceNotes', false);
  await setting('support.voiceMaxSeconds', 120);
  await setting('support.openTicketLimit', 5);
  await setting('support.repeatedLookbackDays', 0);
  await setting('support.reopenDays', 7);
  await setting('support.autoCloseDays', 7);
});

describe('Farmer app: Help & Support', () => {
  it('options: types in the farmer language with rules, my active crops, voice notes and the open limit; FAQs and helpline', async () => {
    const c = await ctx();
    const f = await appFarmer();
    await prisma.masterValue.update({ where: { id: c.query.id }, data: { translations: { mr: 'सामान्य' } } });
    await prisma.farmerProfile.update({ where: { id: f.id }, data: { language: 'mr' } });
    const p = await plantation(f);
    const o = await get<{
      complaintTypes: { id: string; name: string; photoRequired: boolean }[];
      queryTypes: { id: string; name: string; photoRequired: boolean; showsCrop: boolean }[];
      plantations: { id: string; label: string }[];
      voiceNotes: { enabled: boolean; maxSeconds: number };
      openTicketLimit: number;
    }>('/farmer/support/options', f.session);
    expect(o.complaintTypes).toEqual(expect.arrayContaining([{ id: c.complaint.id, name: c.complaint.name, photoRequired: false }]));
    expect(o.queryTypes).toEqual(
      expect.arrayContaining([
        { id: c.query.id, name: 'सामान्य', photoRequired: false, showsCrop: false },
        { id: c.scheduleQuery.id, name: c.scheduleQuery.name, photoRequired: false, showsCrop: false },
        { id: c.cropQuery.id, name: c.cropQuery.name, photoRequired: true, showsCrop: true },
      ]),
    );
    const dmy = `${day(-5).slice(8, 10)}/${day(-5).slice(5, 7)}/${day(-5).slice(0, 4)}`;
    expect(o.plantations).toEqual([{ id: p.id, label: `${c.crop.name} · ${p.farmName} (${dmy})` }]);
    expect(o.voiceNotes).toEqual({ enabled: false, maxSeconds: 120 });
    expect(o.openTicketLimit).toBe(5);
    // Voice note max length: Settings → support.voiceMaxSeconds (10–600 s).
    await setting('support.voiceMaxSeconds', 60);
    try {
      expect((await get<{ voiceNotes: object }>('/farmer/support/options', f.session)).voiceNotes).toEqual({
        enabled: false,
        maxSeconds: 60,
      });
    } finally {
      await setting('support.voiceMaxSeconds', 120);
    }
    expect((await call('put', '/settings/support.voiceMaxSeconds', { value: 5 })).status).toBe(400);
    expect((await call('put', '/settings/support.voiceMaxSeconds', { value: 601 })).status).toBe(400);
    // Seeded defaults and rules.
    const seeded = await prisma.masterValue.findFirstOrThrow({
      where: { type: 'query_type', name: 'Schedule Query' },
      include: { supportTypeRule: true },
    });
    expect(seeded.supportTypeRule).toMatchObject({ route: 'OFFICER', photoRequired: false });

    const faq = await ok('/content/faqs', {
      title: { en: `Ticket help ${uid()}?`, mr: 'तिकीट मदत?' },
      body: { en: 'Raise a ticket.', mr: 'तिकीट करा.' },
    });
    expect((await call('post', `/content/faqs/${faq.id}/workflow`, { action: 'publish' })).status).toBe(200);
    await setting('support.helplineNumber', '1800123456');
    await setting('support.helplineHours', 'Mon–Sat, 9:00–18:00');
    const faqs = await get<{ faqs: { id: string; question: string; answer: string }[]; helpline: object }>(
      '/farmer/support/faqs',
      f.session,
    );
    expect(faqs.faqs).toEqual(expect.arrayContaining([{ id: faq.id, question: 'तिकीट मदत?', answer: 'तिकीट करा.' }]));
    expect(faqs.helpline).toEqual({ number: '1800123456', hours: 'Mon–Sat, 9:00–18:00' });
    await setting('support.helplineNumber', '');
    await setting('support.helplineHours', '');
    // Not for admins without a farmer profile.
    expect((await call('get', '/farmer/support/options')).status).toBe(403);
  });

  it('create: type list, own plantation, photo rule, voice note setting; numbers, files and the farmer notification', async () => {
    const c = await ctx();
    const f = await appFarmer();
    const other = await appFarmer();
    const otherPlantation = await plantation(other);
    const p = await plantation(f);

    const wrongList = await raise(f, { requestType: 'COMPLAINT', typeId: c.query.id });
    expect(wrongList.status).toBe(422);
    expect(wrongList.body.error.details[0]).toMatchObject({ field: 'body.typeId', message: 'Choose a complaint type from the list' });
    const notMine = await raise(f, { requestType: 'QUERY', typeId: c.query.id, plantationId: otherPlantation.id });
    expect(notMine.status).toBe(422);
    expect(notMine.body.error.details[0].field).toBe('body.plantationId');
    const noPhoto = await raise(f, { requestType: 'QUERY', typeId: c.cropQuery.id, plantationId: p.id });
    expect(noPhoto.status).toBe(422);
    expect(noPhoto.body.error.details[0]).toEqual({ field: 'body.photoFileKeys', message: 'Add at least one photo of the crop problem.' });
    expect((await raise(f, { requestType: 'QUERY', typeId: c.query.id, subject: 'Hi' })).status).toBe(422);
    const voice = await upload('TICKET_VOICE', f.session, { name: 'v.m4a', mime: 'audio/mp4', bytes: M4A });
    const voiceOff = await raise(f, { requestType: 'QUERY', typeId: c.query.id, voiceFileKey: voice });
    expect(voiceOff.status).toBe(422);
    expect(voiceOff.body.error.details[0].field).toBe('body.voiceFileKey');
    const inactive = await ok('/masters/complaint_type', { name: `Old ${uid()}` });
    expect((await call('patch', `/masters/complaint_type/${inactive.id}/status`, { isActive: false })).status).toBe(200);
    expect((await raise(f, { requestType: 'COMPLAINT', typeId: inactive.id })).status).toBe(422);

    await setting('support.voiceNotes', true);
    const photos = [await upload('TICKET_PHOTO', f.session), await upload('TICKET_PHOTO', f.session)];
    const t = await raised(f, {
      requestType: 'QUERY',
      typeId: c.cropQuery.id,
      plantationId: p.id,
      photoFileKeys: photos,
      voiceFileKey: voice,
    });
    await setting('support.voiceNotes', false);
    expect(t.status).toBe('OPEN');
    expect(t.ticketNo).toMatch(new RegExp(`^SCT-TKT-${day().replace(/-/g, '')}-\\d{4}$`));
    const row = await prisma.supportTicket.findUniqueOrThrow({ where: { id: t.ticketId } });
    expect(row).toMatchObject({ route: 'CROP_EXPERT', cropId: c.crop.id, plantationId: p.id, isRepeated: false, createdById: f.userId });
    const detail = await get<Record<string, unknown>>(`/farmer/tickets/${t.ticketId}`, f.session);
    expect(detail).toMatchObject({
      ticketId: t.ticketId,
      requestType: 'QUERY',
      type: { id: c.cropQuery.id, name: c.cropQuery.name },
      crop: { id: c.crop.id, name: c.crop.name },
      status: 'OPEN',
      photoKeys: photos,
      voiceKey: voice,
      messages: [],
      canReply: true,
      canReopen: false,
    });
    // The farmer and admins with support_tickets:view open the files; another farmer does not.
    expect((await call('get', `/files/url?fileKey=${encodeURIComponent(photos[0]!)}`, undefined, f.session)).status).toBe(200);
    const viewer = await createUser({ 'support_tickets:view': 'ALL' });
    expect((await call('get', `/files/url?fileKey=${encodeURIComponent(voice)}`, undefined, viewer)).status).toBe(200);
    expect((await call('get', `/files/url?fileKey=${encodeURIComponent(photos[1]!)}`, undefined, other.session)).status).toBe(404);
    const [created] = await notes(f.userId, 'TICKET_CREATED');
    expect(created).toMatchObject({ title: `Ticket ${t.ticketNo} received` });
    expect(created!.deepLink).toEqual({ screen: 'TICKET_DETAILS', params: { ticketId: t.ticketId } });
    expect(await prisma.auditLog.count({ where: { action: 'SUPPORT_TICKET_CREATED', entityId: t.ticketId, actorId: f.userId } })).toBe(1);
    // Numbers grow per day.
    const t2 = await complaint(f);
    expect(Number(t2.ticketNo.slice(-4))).toBeGreaterThan(Number(t.ticketNo.slice(-4)));
    // Another farmer cannot see it.
    expect((await call('get', `/farmer/tickets/${t.ticketId}`, undefined, other.session)).status).toBe(404);
  });

  it('routing: Schedule Query → the Officer (notified); no Officer → central support with a history note', async () => {
    const c = await ctx();
    const f = await appFarmer();
    const t = await raised(f, { requestType: 'QUERY', typeId: c.scheduleQuery.id });
    expect(await prisma.supportTicket.findUniqueOrThrow({ where: { id: t.ticketId } })).toMatchObject({
      route: 'OFFICER',
      officerId: c.officer.id,
    });
    const routed = (await notes(c.officerUser.userId, 'TICKET_ROUTED_OFFICER')).at(-1)!;
    expect(routed.title).toBe(`New ticket from ${f.name}`);
    expect(routed.message).toContain(t.ticketNo);
    expect(routed.message).toContain(c.scheduleQuery.name);
    expect(routed.deepLink).toEqual({ screen: 'FARMER_DETAILS', params: { farmerId: f.id } });

    const lone = await appFarmer({ officerId: null });
    const t2 = await raised(lone, { requestType: 'QUERY', typeId: c.scheduleQuery.id });
    expect(await prisma.supportTicket.findUniqueOrThrow({ where: { id: t2.ticketId } })).toMatchObject({
      route: 'CENTRAL',
      officerId: null,
    });
    const admin = await get<{ route: string; officer: unknown; history: { event: string; to: string; note: string }[] }>(
      `/support-tickets/${t2.ticketId}`,
    );
    expect(admin).toMatchObject({ route: 'CENTRAL', officer: null });
    expect(admin.history[0]).toMatchObject({ event: 'CREATED', to: 'CENTRAL', note: 'No Officer selected – sent to central support' });
    // A deactivated Officer counts as none.
    const off = await appFarmer();
    await prisma.officerProfile.update({ where: { id: c.officer.id }, data: { status: 'DEACTIVATED' } });
    try {
      const t3 = await raised(off, { requestType: 'QUERY', typeId: c.scheduleQuery.id });
      expect((await prisma.supportTicket.findUniqueOrThrow({ where: { id: t3.ticketId } })).route).toBe('CENTRAL');
    } finally {
      await prisma.officerProfile.update({ where: { id: c.officer.id }, data: { status: 'ACTIVE' } });
    }
    // A type without a rule goes to central support.
    const t4 = await raised(f, { requestType: 'QUERY', typeId: c.query.id });
    expect((await prisma.supportTicket.findUniqueOrThrow({ where: { id: t4.ticketId } })).route).toBe('CENTRAL');
  });

  it('open ticket limit (OPEN + IN_PROGRESS) → 409; resolved tickets do not count', async () => {
    await setting('support.openTicketLimit', 2);
    try {
      const f = await appFarmer();
      const a = await complaint(f);
      await complaint(f);
      const third = await raise(f, { requestType: 'COMPLAINT', typeId: (await ctx()).complaint.id });
      expect(third.status).toBe(409);
      expect(third.body.error.message).toBe('You already have 2 open tickets. Please wait for a response before raising a new one.');
      expect(
        (await call('patch', `/support-tickets/${a.ticketId}/status`, { status: 'RESOLVED', note: 'Sorted out on the phone.' })).status,
      ).toBe(200);
      await complaint(f);
    } finally {
      await setting('support.openTicketLimit', 5);
    }
  });

  it('repeated complaints: the 3rd complaint of one type is flagged (admins told), within the look-back only; never shown to the farmer', async () => {
    const c = await ctx();
    const f = await appFarmer();
    const lister = await createUser({ 'support_tickets:list': 'ALL', 'support_tickets:view': 'ALL' });
    const ownLister = await createUser({ 'support_tickets:list': 'OWN' });
    // The alert deep-links to the ticket: list without view, or view OWN on someone else's farmer, gets nothing;
    // an OWN lister + viewer who created the farmer does.
    const listOnly = await createUser({ 'support_tickets:list': 'ALL' });
    const splitScope = await createUser({ 'support_tickets:list': 'ALL', 'support_tickets:view': 'OWN' });
    const creator = await createUser({ 'support_tickets:list': 'OWN', 'support_tickets:view': 'OWN' });
    await prisma.farmerProfile.update({ where: { id: f.id }, data: { createdById: creator.user.id } });
    const a = await complaint(f);
    await complaint(f, c.complaint2.id); // another type does not count
    const b = await complaint(f);
    expect(await prisma.supportTicket.count({ where: { id: { in: [a.ticketId, b.ticketId] }, isRepeated: true } })).toBe(0);
    const third = await complaint(f);
    const row = await prisma.supportTicket.findUniqueOrThrow({ where: { id: third.ticketId } });
    expect(row).toMatchObject({ isRepeated: true, repeatCount: 3 });
    // Admin inbox: listers with ALL and Super Admins; not an OWN lister who did not create the farmer.
    const n = (await notes(lister.user.id, 'REPEATED_COMPLAINT_ADMIN')).find((x) => x.message.includes(third.ticketNo))!;
    expect(n.title).toBe(`Repeated complaint: ${third.ticketNo}`);
    expect(n.message).toContain(`${f.name} raised complaint ${third.ticketNo} (${c.complaint.name}), complaint no. 3`);
    expect(n.message).toContain(a.ticketNo);
    expect(n.message).not.toContain('Please help');
    expect(n.deepLink).toEqual({ screen: 'SUPPORT_TICKET', params: { ticketId: third.ticketId } });
    expect((await notes((await superAdmin()).user.id, 'REPEATED_COMPLAINT_ADMIN')).some((x) => x.message.includes(third.ticketNo))).toBe(
      true,
    );
    expect((await notes(ownLister.user.id, 'REPEATED_COMPLAINT_ADMIN')).length).toBe(0);
    for (const u of [listOnly, splitScope]) expect(await notes(u.user.id, 'REPEATED_COMPLAINT_ADMIN')).toHaveLength(0);
    expect((await notes(creator.user.id, 'REPEATED_COMPLAINT_ADMIN')).map((x) => x.deepLink)).toEqual([
      { screen: 'SUPPORT_TICKET', params: { ticketId: third.ticketId } },
    ]);
    expect((await call('get', `/support-tickets/${third.ticketId}`, undefined, creator)).status).toBe(200);
    // The admin inbox reads it through the notification centre.
    const inbox = await call('get', '/notification-centre?limit=100', undefined, lister);
    expect(inbox.body.data.some((x: { type: string }) => x.type === 'REPEATED_COMPLAINT_ADMIN')).toBe(true);

    // Admin detail: earlier tickets; the repeated queue lists it.
    const d = await get<{ isRepeated: boolean; repeatCount: number; earlierTickets: { ticketNo: string }[] }>(
      `/support-tickets/${third.ticketId}`,
    );
    expect(d).toMatchObject({ isRepeated: true, repeatCount: 3 });
    expect(d.earlierTickets.map((x) => x.ticketNo)).toEqual([b.ticketNo, a.ticketNo]);
    const queue = await call('get', `/support-tickets/repeated?farmerId=${f.id}`);
    expect(queue.body.data.map((x: { id: string }) => x.id)).toEqual([third.ticketId]);
    expect((await get<{ earlierTickets: unknown[] }>(`/support-tickets/${a.ticketId}`)).earlierTickets).toEqual([]);

    // The farmer never sees the flag (nor assignee, route, officer).
    const list = await call('get', '/farmer/tickets', undefined, f.session);
    const item = list.body.data.find((x: { ticketId: string }) => x.ticketId === third.ticketId);
    expect(Object.keys(item).sort()).toEqual(['requestType', 'status', 'subject', 'ticketId', 'ticketNo', 'type', 'updatedAt']);
    const own = await get<Record<string, unknown>>(`/farmer/tickets/${third.ticketId}`, f.session);
    for (const k of ['isRepeated', 'repeatCount', 'assignee', 'route', 'officer', 'earlierTickets', 'history'])
      expect(own).not.toHaveProperty(k);

    // Look-back: complaints older than the window do not count.
    const g = await appFarmer();
    const old1 = await complaint(g);
    const old2 = await complaint(g);
    await prisma.supportTicket.updateMany({ where: { id: { in: [old1.ticketId, old2.ticketId] } }, data: { createdAt: daysAgo(10) } });
    await setting('support.repeatedLookbackDays', 5);
    try {
      const fresh = await complaint(g);
      expect((await prisma.supportTicket.findUniqueOrThrow({ where: { id: fresh.ticketId } })).isRepeated).toBe(false);
      await complaint(g);
      const third2 = await complaint(g);
      expect(await prisma.supportTicket.findUniqueOrThrow({ where: { id: third2.ticketId } })).toMatchObject({
        isRepeated: true,
        repeatCount: 3,
      });
    } finally {
      await setting('support.repeatedLookbackDays', 0);
    }
  });
});

describe('Tickets: replies, internal notes, status and reopen', () => {
  it('reply / internal note / resolve / reopen / close, with the farmer view and notifications', async () => {
    const c = await ctx();
    const f = await appFarmer();
    const agent = await createUser({ ...ALL });
    const t = await raised(f, { requestType: 'QUERY', typeId: c.query.id });
    const id = t.ticketId;
    const msg = (body: object, s?: Session) => call('post', `/support-tickets/${id}/messages`, body, s);
    const status = (body: object, s?: Session) => call('patch', `/support-tickets/${id}/status`, body, s);
    const farmerSays = (message: string) => call('post', `/farmer/tickets/${id}/messages`, { message }, f.session);

    // Internal note: OPEN stays OPEN, no notification, last message unchanged.
    const before = await prisma.supportTicket.findUniqueOrThrow({ where: { id } });
    const note = await msg({ body: 'Check the dealer stock first.', internal: true }, agent);
    expect(note.status).toBe(201);
    expect(note.body.data).toMatchObject({ authorKind: 'ADMIN', internal: true, author: { id: agent.user.id } });
    const afterNote = await prisma.supportTicket.findUniqueOrThrow({ where: { id } });
    expect(afterNote.status).toBe('OPEN');
    expect(afterNote.lastMessageAt.getTime()).toBe(before.lastMessageAt.getTime());
    expect(await notes(f.userId, 'TICKET_RESPONDED')).toHaveLength(0);
    expect((await msg({ body: 'x' }, agent)).status).toBe(422);

    // Reply: OPEN → IN_PROGRESS, farmer notified.
    const reply = await msg({ body: 'Please send a photo of the leaves.' }, agent);
    expect(reply.status).toBe(201);
    expect((await prisma.supportTicket.findUniqueOrThrow({ where: { id } })).status).toBe('IN_PROGRESS');
    const responded = await notes(f.userId, 'TICKET_RESPONDED');
    expect(responded).toHaveLength(1);
    expect(responded[0]!.deepLink).toEqual({ screen: 'TICKET_DETAILS', params: { ticketId: id } });

    // The farmer sees the reply as TEAM, never the internal note or a name.
    const view = await get<{ messages: Record<string, unknown>[]; canReply: boolean }>(`/farmer/tickets/${id}`, f.session);
    expect(view.messages).toEqual([
      { id: reply.body.data.id, senderType: 'TEAM', message: 'Please send a photo of the leaves.', photoKeys: [], at: expect.any(String) },
    ]);
    expect(view.canReply).toBe(true);

    // Assign, then the farmer replies with a photo: the assignee is told.
    const detail = await get<{ updatedAt: string }>(`/support-tickets/${id}`);
    expect(
      (await call('patch', `/support-tickets/${id}/assign`, { assigneeId: agent.user.id, expectedUpdatedAt: detail.updatedAt })).status,
    ).toBe(200);
    const photo = await upload('TICKET_PHOTO', f.session);
    const fr = await call('post', `/farmer/tickets/${id}/messages`, { message: 'Here it is.', photoFileKeys: [photo] }, f.session);
    expect(fr.status).toBe(201);
    expect(fr.body.data).toMatchObject({ senderType: 'FARMER', message: 'Here it is.', photoKeys: [photo] });
    const told = await notes(agent.user.id, 'TICKET_FARMER_REPLIED_ADMIN');
    expect(told).toHaveLength(1);
    expect(told[0]).toMatchObject({ title: `Farmer replied on ${t.ticketNo}`, message: `${f.name} replied on ticket ${t.ticketNo}.` });
    expect((await call('get', `/files/url?fileKey=${encodeURIComponent(photo)}`, undefined, agent)).status).toBe(200);

    // Resolve: note required, stored as a team message, farmer notified.
    const noNote = await status({ status: 'RESOLVED' }, agent);
    expect(noNote.status).toBe(422);
    expect(noNote.body.error.details[0].field).toBe('body.note');
    expect((await status({ status: 'RESOLVED', note: 'too short' }, agent)).status).toBe(422);
    const resolved = await status({ status: 'RESOLVED', note: 'Spray neem oil twice a week.' }, agent);
    expect(resolved.status).toBe(200);
    expect(resolved.body.data).toMatchObject({ status: 'RESOLVED', resolvedAt: expect.any(String) });
    expect(resolved.body.data.messages.at(-1)).toMatchObject({
      body: 'Spray neem oil twice a week.',
      internal: false,
      authorKind: 'ADMIN',
    });
    expect(await notes(f.userId, 'TICKET_RESOLVED')).toHaveLength(1);

    // RESOLVED: the farmer cannot reply; a team reply needs In progress; an internal note is fine.
    expect((await farmerSays('Thanks a lot')).status).toBe(409);
    const blocked = await msg({ body: 'One more thing.' }, agent);
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.message).toBe('Move the ticket back to In Progress to reply.');
    expect((await msg({ body: 'Follow up next week.', internal: true }, agent)).status).toBe(201);
    expect(await get<{ canReopen: boolean; canReply: boolean }>(`/farmer/tickets/${id}`, f.session)).toMatchObject({
      canReopen: true,
      canReply: false,
    });

    // Reopen (assigned → IN_PROGRESS) with a message; the assignee is told; then reopen again: 409.
    const re = await call('post', `/farmer/tickets/${id}/reopen`, { message: 'It came back again.' }, f.session);
    expect(re.status).toBe(200);
    expect(re.body.data).toMatchObject({ status: 'IN_PROGRESS', canReply: true, canReopen: false });
    expect(re.body.data.messages.at(-1)).toMatchObject({ senderType: 'FARMER', message: 'It came back again.' });
    expect((await prisma.supportTicket.findUniqueOrThrow({ where: { id } })).resolvedAt).toBeNull();
    expect(await notes(agent.user.id, 'TICKET_FARMER_REPLIED_ADMIN')).toHaveLength(2);
    const again = await call('post', `/farmer/tickets/${id}/reopen`, {}, f.session);
    expect(again.status).toBe(409);
    expect(again.body.error.message).toBe('This ticket can no longer be reopened.');

    // Resolved long ago: reopen window passed.
    expect((await status({ status: 'RESOLVED', note: 'Resolved again after the visit.' }, agent)).status).toBe(200);
    await prisma.supportTicket.update({ where: { id }, data: { resolvedAt: daysAgo(8) } });
    expect((await call('post', `/farmer/tickets/${id}/reopen`, {}, f.session)).status).toBe(409);
    // RESOLVED → IN_PROGRESS by the team clears resolvedAt.
    const back = await status({ status: 'IN_PROGRESS' }, agent);
    expect(back.body.data).toMatchObject({ status: 'IN_PROGRESS', resolvedAt: null });

    // Close: final.
    const closed = await status({ status: 'CLOSED', note: 'No response from the farmer.' }, agent);
    expect(closed.body.data).toMatchObject({ status: 'CLOSED', closedAt: expect.any(String) });
    expect(await prisma.supportTicket.findUniqueOrThrow({ where: { id } })).toMatchObject({
      closedById: agent.user.id,
      closeReason: 'No response from the farmer.',
    });
    const fromClosed = await status({ status: 'IN_PROGRESS' }, agent);
    expect(fromClosed.status).toBe(409);
    expect(fromClosed.body.error.message).toBe('A ticket that is Closed cannot be moved to In progress.');
    expect((await msg({ body: 'Late note.', internal: true }, agent)).status).toBe(409);
    expect((await farmerSays('Hello again')).status).toBe(409);
    expect((await call('patch', `/support-tickets/${id}/assign`, { assigneeId: null })).status).toBe(409);

    // History and the farmer view of the whole thread.
    const h = await get<{ history: { event: string; from: string | null; to: string | null }[] }>(`/support-tickets/${id}`);
    expect(h.history.map((e) => [e.event, e.from, e.to])).toEqual([
      ['CREATED', null, 'CENTRAL'],
      ['STATUS_CHANGED', 'OPEN', 'IN_PROGRESS'],
      ['ASSIGNED', null, `Test ${agent.user.username.slice(5)}`],
      ['STATUS_CHANGED', 'IN_PROGRESS', 'RESOLVED'],
      ['REOPENED', 'RESOLVED', 'IN_PROGRESS'],
      ['STATUS_CHANGED', 'IN_PROGRESS', 'RESOLVED'],
      ['STATUS_CHANGED', 'RESOLVED', 'IN_PROGRESS'],
      ['STATUS_CHANGED', 'IN_PROGRESS', 'CLOSED'],
    ]);
    const farmerView = await get<{ messages: { senderType: string }[] }>(`/farmer/tickets/${id}`, f.session);
    expect(farmerView.messages.map((m) => m.senderType)).toEqual(['TEAM', 'FARMER', 'TEAM', 'FARMER', 'TEAM', 'TEAM']);
    expect(await prisma.ticketMessage.count({ where: { ticketId: id, internal: true } })).toBe(2);
    expect(await prisma.auditLog.count({ where: { entityId: id, action: 'SUPPORT_TICKET_STATUS_CHANGED' } })).toBe(4);
    // No transition OPEN → OPEN (validator) and IN_PROGRESS → IN_PROGRESS is refused.
    const t2 = await raised(f, { requestType: 'QUERY', typeId: c.query.id });
    expect((await call('patch', `/support-tickets/${t2.ticketId}/status`, { status: 'OPEN' })).status).toBe(422);
    expect((await call('patch', `/support-tickets/${t2.ticketId}/status`, { status: 'IN_PROGRESS' })).status).toBe(200);
    expect((await call('patch', `/support-tickets/${t2.ticketId}/status`, { status: 'IN_PROGRESS' })).status).toBe(409);
  });

  it('assign: assignees, 422 for others, 409 when stale, history and the assignee notification', async () => {
    const c = await ctx();
    const f = await appFarmer();
    const agent = await createUser({ ...ALL });
    const editor = await createUser({ 'support_tickets:list': 'ALL', 'support_tickets:edit': 'ALL', 'support_tickets:view': 'ALL' });
    const outsider = await createUser({ 'farmers:list': 'ALL' });
    const t = await raised(f, { requestType: 'QUERY', typeId: c.query.id });
    const id = t.ticketId;

    const assignees = await get<{ id: string; name: string; email: string; openTickets: number }[]>('/support-tickets/assignees', editor);
    expect(assignees.map((a) => a.id)).toEqual(expect.arrayContaining([agent.user.id, editor.user.id, (await superAdmin()).user.id]));
    expect(assignees.map((a) => a.id)).not.toContain(outsider.user.id);
    expect(assignees.map((a) => a.id)).not.toContain(f.userId);
    expect((await call('get', '/support-tickets/assignees', undefined, agent)).status).toBe(200);
    expect((await call('get', '/support-tickets/assignees', undefined, outsider)).status).toBe(403);

    const bad = await call('patch', `/support-tickets/${id}/assign`, { assigneeId: outsider.user.id }, editor);
    expect(bad.status).toBe(422);
    expect(bad.body.error.details[0]).toEqual({ field: 'body.assigneeId', message: 'This person cannot open this ticket' });
    const d = await get<{ updatedAt: string }>(`/support-tickets/${id}`, editor);
    const assigned = await call(
      'patch',
      `/support-tickets/${id}/assign`,
      { assigneeId: agent.user.id, expectedUpdatedAt: d.updatedAt },
      editor,
    );
    expect(assigned.status).toBe(200);
    expect(assigned.body.data.assignee).toEqual({ id: agent.user.id, name: expect.any(String) });
    const stale = await call(
      'patch',
      `/support-tickets/${id}/assign`,
      { assigneeId: editor.user.id, expectedUpdatedAt: d.updatedAt },
      editor,
    );
    expect(stale.status).toBe(409);
    expect(stale.body.error.message).toBe('This ticket was changed by someone else. Reload it and try again.');
    const staleStatus = await call(
      'patch',
      `/support-tickets/${id}/status`,
      { status: 'IN_PROGRESS', expectedUpdatedAt: d.updatedAt },
      editor,
    );
    expect(staleStatus.status).toBe(409);
    const n = await notes(agent.user.id, 'TICKET_ASSIGNED_ADMIN');
    expect(n).toHaveLength(1);
    expect(n[0]).toMatchObject({ title: `Ticket ${t.ticketNo} assigned to you` });
    expect(n[0]!.deepLink).toEqual({ screen: 'SUPPORT_TICKET', params: { ticketId: id } });
    expect(
      (await get<{ id: string; openTickets: number }[]>('/support-tickets/assignees', editor)).find((a) => a.id === agent.user.id)!
        .openTickets,
    ).toBe(1);

    // Self-assignment: no notification. Unassign: UNASSIGNED event.
    const self = await call(
      'patch',
      `/support-tickets/${id}/assign`,
      { assigneeId: editor.user.id, expectedUpdatedAt: assigned.body.data.updatedAt },
      editor,
    );
    expect(self.status).toBe(200);
    expect(await notes(editor.user.id, 'TICKET_ASSIGNED_ADMIN')).toHaveLength(0);
    const none = await call('patch', `/support-tickets/${id}/assign`, { assigneeId: null }, editor);
    expect(none.body.data.assignee).toBeNull();
    expect(none.body.data.history.map((e: { event: string }) => e.event)).toEqual(['CREATED', 'ASSIGNED', 'ASSIGNED', 'UNASSIGNED']);
    expect(await prisma.auditLog.count({ where: { entityId: id, action: 'SUPPORT_TICKET_ASSIGNED' } })).toBe(3);
    // Permission: assign needs support_tickets:edit.
    expect((await call('patch', `/support-tickets/${id}/assign`, { assigneeId: null }, outsider)).status).toBe(403);
  });

  it('assignees follow who can open the ticket (list + view; OWN = the farmer creator); assign validates; lost access → no alerts', async () => {
    const c = await ctx();
    const creator = await createUser({ 'support_tickets:list': 'OWN', 'support_tickets:view': 'OWN' });
    const otherOwn = await createUser({ 'support_tickets:list': 'OWN', 'support_tickets:view': 'OWN' });
    const viewOnly = await createUser({ 'support_tickets:view': 'ALL' });
    const splitScope = await createUser({ 'support_tickets:list': 'ALL', 'support_tickets:view': 'OWN' });
    const allAgent = await createUser({ 'support_tickets:list': 'ALL', 'support_tickets:view': 'ALL' });
    const ownEditor = await createUser({ 'support_tickets:edit': 'OWN', 'support_tickets:view': 'OWN' });
    const f = await appFarmer();
    await prisma.farmerProfile.update({ where: { id: f.id }, data: { createdById: creator.user.id } });
    const t = await raised(f, { requestType: 'QUERY', typeId: c.query.id });
    const id = t.ticketId;
    const admin = await superAdmin();
    const ids = async (qs = '') => (await get<{ id: string }[]>(`/support-tickets/assignees${qs}`)).map((a) => a.id);

    // Without a ticket (list filters): ALL-scope holders of both keys and Super Admins (no one holds a ticket yet).
    const general = await ids();
    expect(general).toEqual(expect.arrayContaining([allAgent.user.id, admin.user.id]));
    for (const u of [creator, otherOwn, viewOnly, splitScope]) expect(general).not.toContain(u.user.id);
    // For this ticket: also the OWN holder who created the farmer.
    const forTicket = await ids(`?ticketId=${id}`);
    expect(forTicket).toEqual(expect.arrayContaining([allAgent.user.id, admin.user.id, creator.user.id]));
    for (const u of [otherOwn, viewOnly, splitScope]) expect(forTicket).not.toContain(u.user.id);
    expect((await call('get', '/support-tickets/assignees?ticketId=nope')).status).toBe(422);
    expect((await call('get', '/support-tickets/assignees?ticketId=00000000-0000-4000-8000-000000000000')).status).toBe(404);
    // The caller needs edit + view on that ticket.
    expect((await call('get', `/support-tickets/assignees?ticketId=${id}`, undefined, ownEditor)).status).toBe(403);
    expect((await call('get', '/support-tickets/assignees', undefined, ownEditor)).status).toBe(200);

    // Assign: someone who cannot open the ticket → 422; the farmer's creator (OWN) is fine and is told.
    for (const u of [otherOwn, viewOnly, splitScope]) {
      const bad = await call('patch', `/support-tickets/${id}/assign`, { assigneeId: u.user.id });
      expect(bad.status).toBe(422);
      expect(bad.body.error.details[0]).toEqual({ field: 'body.assigneeId', message: 'This person cannot open this ticket' });
    }
    expect((await call('patch', `/support-tickets/${id}/assign`, { assigneeId: creator.user.id })).status).toBe(200);
    expect(await notes(creator.user.id, 'TICKET_ASSIGNED_ADMIN')).toHaveLength(1);
    expect((await call('get', `/support-tickets/${id}`, undefined, creator)).status).toBe(200);
    const mine = await call('get', '/support-tickets?assigneeId=me', undefined, creator);
    expect(mine.body.data.map((x: { id: string }) => x.id)).toEqual([id]);
    // Once assigned, the list filter offers them too (they hold an open ticket the caller can see).
    const afterAssign = await ids();
    expect(afterAssign).toContain(creator.user.id);
    for (const u of [otherOwn, viewOnly, splitScope]) expect(afterAssign).not.toContain(u.user.id);

    // Farmer replies reach the assignee while they can open the ticket ...
    expect((await call('post', `/farmer/tickets/${id}/messages`, { message: 'Any update?' }, f.session)).status).toBe(201);
    expect(await notes(creator.user.id, 'TICKET_FARMER_REPLIED_ADMIN')).toHaveLength(1);
    // ... and stop once they lost it (view removed from their role); reopen likewise.
    const viewPerm = await prisma.permission.findFirstOrThrow({ where: { key: 'support_tickets:view' } });
    await prisma.rolePermission.deleteMany({ where: { roleId: creator.roleId!, permissionId: viewPerm.id } });
    expect((await call('post', `/farmer/tickets/${id}/messages`, { message: 'Hello again?' }, f.session)).status).toBe(201);
    expect((await call('patch', `/support-tickets/${id}/status`, { status: 'RESOLVED', note: 'Answered on the phone.' })).status).toBe(200);
    expect((await call('post', `/farmer/tickets/${id}/reopen`, { message: 'Not solved yet.' }, f.session)).status).toBe(200);
    expect(await notes(creator.user.id, 'TICKET_FARMER_REPLIED_ADMIN')).toHaveLength(1);
    // A deactivated assignee is skipped too.
    expect((await call('patch', `/support-tickets/${id}/assign`, { assigneeId: allAgent.user.id })).status).toBe(200);
    await prisma.user.update({ where: { id: allAgent.user.id }, data: { isActive: false } });
    expect((await call('post', `/farmer/tickets/${id}/messages`, { message: 'Still waiting.' }, f.session)).status).toBe(201);
    expect(await notes(allAgent.user.id, 'TICKET_FARMER_REPLIED_ADMIN')).toHaveLength(0);
    // The farmer's creator with view removed is no longer assignable.
    expect((await call('patch', `/support-tickets/${id}/assign`, { assigneeId: creator.user.id })).status).toBe(422);
  }, 120_000);

  it('every admin change also needs view scope on the ticket (reply / note / assign / status → 403 without it)', async () => {
    const c = await ctx();
    const f = await appFarmer(); // created by the Super Admin
    const t = await raised(f, { requestType: 'QUERY', typeId: c.query.id });
    const id = t.ticketId;
    const createViewOwn = await createUser({ 'support_tickets:create': 'ALL', 'support_tickets:view': 'OWN' });
    const createOnly = await createUser({ 'support_tickets:create': 'ALL' });
    const editViewOwn = await createUser({ 'support_tickets:edit': 'ALL', 'support_tickets:view': 'OWN' });
    const editOnly = await createUser({ 'support_tickets:edit': 'ALL' });
    const full = await createUser({ ...ALL });

    for (const u of [createViewOwn, createOnly]) {
      expect((await call('post', `/support-tickets/${id}/messages`, { body: 'A reply from outside.' }, u)).status).toBe(403);
      expect((await call('post', `/support-tickets/${id}/messages`, { body: 'A note from outside.', internal: true }, u)).status).toBe(403);
    }
    for (const u of [editViewOwn, editOnly]) {
      expect((await call('patch', `/support-tickets/${id}/assign`, { assigneeId: full.user.id }, u)).status).toBe(403);
      expect((await call('patch', `/support-tickets/${id}/status`, { status: 'IN_PROGRESS' }, u)).status).toBe(403);
      expect((await call('get', `/support-tickets/assignees?ticketId=${id}`, undefined, u)).status).toBe(403);
    }
    expect(await prisma.ticketMessage.count({ where: { ticketId: id } })).toBe(0);
    expect(await prisma.supportTicket.findUniqueOrThrow({ where: { id } })).toMatchObject({ status: 'OPEN', assigneeId: null });
    expect(await notes(f.userId, 'TICKET_RESPONDED')).toHaveLength(0);
    // With view scope the same actions work.
    expect((await call('post', `/support-tickets/${id}/messages`, { body: 'We are looking into it.' }, full)).status).toBe(201);
    expect((await call('patch', `/support-tickets/${id}/assign`, { assigneeId: full.user.id }, full)).status).toBe(200);
  }, 120_000);

  it('farmer list "updated": the last message or status change; assignment and internal notes do not count', async () => {
    const c = await ctx();
    const f = await appFarmer();
    const t = await raised(f, { requestType: 'QUERY', typeId: c.query.id });
    const id = t.ticketId;
    const longAgo = daysAgo(3);
    await prisma.supportTicket.update({ where: { id }, data: { lastMessageAt: longAgo } });
    const updated = async () => {
      const list = await call('get', '/farmer/tickets?limit=100', undefined, f.session);
      return new Date(list.body.data.find((x: { ticketId: string }) => x.ticketId === id).updatedAt).getTime();
    };
    expect(await updated()).toBe(longAgo.getTime());
    // Admin-only changes: unchanged.
    expect((await call('patch', `/support-tickets/${id}/assign`, { assigneeId: (await superAdmin()).user.id })).status).toBe(200);
    expect((await call('post', `/support-tickets/${id}/messages`, { body: 'Internal only.', internal: true })).status).toBe(201);
    expect(await updated()).toBe(longAgo.getTime());
    // A status change without a message (Mark in progress) shows as an update.
    const before = Date.now() - 1000;
    expect((await call('patch', `/support-tickets/${id}/status`, { status: 'IN_PROGRESS' })).status).toBe(200);
    expect(await updated()).toBeGreaterThanOrEqual(before);
    // The auto-close job too.
    expect((await call('patch', `/support-tickets/${id}/status`, { status: 'RESOLVED', note: 'Resolved during the test.' })).status).toBe(
      200,
    );
    const old = daysAgo(30);
    await prisma.supportTicket.update({ where: { id }, data: { resolvedAt: old, lastMessageAt: old } });
    await prisma.ticketEvent.updateMany({ where: { ticketId: id }, data: { createdAt: old } });
    expect(await updated()).toBe(old.getTime());
    const jobAt = new Date();
    await autoCloseResolvedTickets(jobAt);
    expect((await prisma.supportTicket.findUniqueOrThrow({ where: { id } })).status).toBe('CLOSED');
    expect(await updated()).toBe(jobAt.getTime());
  }, 120_000);

  it('files.attach claims a file atomically: the second of two concurrent attaches fails and rolls back', async () => {
    const f = await appFarmer();
    const key = await upload('TICKET_PHOTO', f.session);
    const access = { userId: f.userId } as AccessContext;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let firstAttached!: () => void;
    const attachedOnce = new Promise<void>((r) => (firstAttached = r));
    const first = prisma.$transaction(
      async (tx) => {
        await filesService.attach(access, [key], ['TICKET_PHOTO'], { type: 'race_test', id: '00000000-0000-4000-8000-00000000000a' }, tx);
        firstAttached();
        await gate; // hold the row lock until the second transaction has read the file as UPLOADED
      },
      { timeout: 20_000 },
    );
    await attachedOnce;
    const second = prisma.$transaction(
      (tx) => filesService.attach(access, [key], ['TICKET_PHOTO'], { type: 'race_test', id: '00000000-0000-4000-8000-00000000000b' }, tx),
      { timeout: 20_000, maxWait: 20_000 },
    );
    const outcome = second.then(
      () => 'attached',
      (e: Error) => e.message,
    );
    await new Promise((r) => setTimeout(r, 500));
    release();
    await first;
    expect(await outcome).toMatch(/already used/);
    expect(await prisma.storedFile.findUniqueOrThrow({ where: { key } })).toMatchObject({
      status: 'ATTACHED',
      refType: 'race_test',
      refId: '00000000-0000-4000-8000-00000000000a',
    });
    // Through the API: the same photo on two tickets' replies at once → exactly one reply is kept.
    const c = await ctx();
    const a = await raised(f, { requestType: 'QUERY', typeId: c.query.id });
    const b = await raised(f, { requestType: 'QUERY', typeId: c.query.id });
    const photo = await upload('TICKET_PHOTO', f.session);
    const results = await Promise.all(
      [a, b].map((t) =>
        call('post', `/farmer/tickets/${t.ticketId}/messages`, { message: 'Same photo twice.', photoFileKeys: [photo] }, f.session),
      ),
    );
    expect(results.map((r) => r.status).sort()).toEqual([201, 400]);
    expect(await prisma.ticketMessage.count({ where: { ticketId: { in: [a.ticketId, b.ticketId] }, body: 'Same photo twice.' } })).toBe(1);
  }, 120_000);
});

describe('Admin Panel: list, counts, export, type rules, farmer tab, OWN scope', () => {
  it('list filters, counts and OWN scope (farmers you created)', async () => {
    const c = await ctx();
    const owner = await createUser({ 'support_tickets:list': 'OWN', 'support_tickets:view': 'OWN', 'support_tickets:edit': 'OWN' });
    const f = await appFarmer();
    const mine = await appFarmer();
    await prisma.farmerProfile.update({ where: { id: mine.id }, data: { createdById: owner.user.id } });
    const a = await raised(f, { requestType: 'QUERY', typeId: c.query.id, subject: `Unique subject ${uid()}` });
    const b = await complaint(f);
    const m = await complaint(mine);
    const list = async (q: string, s?: Session) =>
      (await call('get', `/support-tickets?limit=100&${q}`, undefined, s)).body.data.map((x: { id: string }) => x.id);

    // Default order: newest ticket first (b was raised after a).
    expect(await list(`farmerId=${f.id}`)).toEqual([b.ticketId, a.ticketId]);
    expect(await list(`farmerId=${f.id}&sortBy=createdAt&sortOrder=asc`)).toEqual([a.ticketId, b.ticketId]);
    expect(await list(`farmerId=${f.id}&requestType=COMPLAINT`)).toEqual([b.ticketId]);
    expect(await list(`farmerId=${f.id}&typeId=${c.query.id}`)).toEqual([a.ticketId]);
    expect(await list(`farmerId=${f.id}&route=CENTRAL`)).toHaveLength(2);
    expect(await list(`search=${encodeURIComponent(a.ticketNo)}`)).toEqual([a.ticketId]);
    expect(await list(`farmerId=${f.id}&search=${encodeURIComponent(f.code)}`)).toHaveLength(2);
    expect(await list(`farmerId=${f.id}&locationId=${c.district.id}`)).toHaveLength(2);
    expect(await list(`farmerId=${f.id}&repeated=false`)).toHaveLength(2);
    expect(await list(`farmerId=${f.id}&assigneeId=none`)).toHaveLength(2);
    expect(await list(`farmerId=${f.id}&from=${day()}&to=${day()}`)).toHaveLength(2);
    expect(await list(`farmerId=${f.id}&from=${day(1)}`)).toHaveLength(0);
    expect((await call('get', `/support-tickets?from=${day(1)}&to=${day()}`)).status).toBe(422);
    expect((await call('get', '/support-tickets?status=NOPE')).status).toBe(422);
    // assigneeId=me; default statuses leave CLOSED out.
    const admin = await superAdmin();
    expect((await call('patch', `/support-tickets/${a.ticketId}/assign`, { assigneeId: admin.user.id })).status).toBe(200);
    expect(await list(`farmerId=${f.id}&assigneeId=me`)).toEqual([a.ticketId]);
    expect(
      (await call('patch', `/support-tickets/${b.ticketId}/status`, { status: 'CLOSED', note: 'Duplicate of another ticket.' })).status,
    ).toBe(200);
    expect(await list(`farmerId=${f.id}`)).toEqual([a.ticketId]);
    expect(await list(`farmerId=${f.id}&status=CLOSED`)).toEqual([b.ticketId]);
    const row = (await call('get', `/support-tickets?farmerId=${f.id}`)).body.data[0];
    expect(row).toMatchObject({
      id: a.ticketId,
      ticketNo: a.ticketNo,
      requestType: 'QUERY',
      type: { id: c.query.id, name: c.query.name },
      status: 'OPEN',
      route: 'CENTRAL',
      farmer: { id: f.id, code: f.code, name: f.name, villagePath: expect.stringContaining('TVillage') },
      officer: null,
      assignee: { id: admin.user.id },
      crop: null,
      plantationId: null,
      isRepeated: false,
      repeatCount: null,
      messageCount: 0,
    });

    // OWN scope: only the owner's farmers; others 403; counts over the scope.
    expect(await list('', owner)).toEqual([m.ticketId]);
    expect((await call('get', `/support-tickets/${a.ticketId}`, undefined, owner)).status).toBe(403);
    expect((await call('get', `/support-tickets/${m.ticketId}`, undefined, owner)).status).toBe(200);
    expect((await call('patch', `/support-tickets/${a.ticketId}/status`, { status: 'IN_PROGRESS' }, owner)).status).toBe(403);
    expect(await get('/support-tickets/counts', owner)).toEqual({ open: 1, inProgress: 0, resolved: 0, repeatedOpen: 0, unassigned: 1 });
    const all = await get<Record<string, number>>('/support-tickets/counts');
    expect(all.open).toBeGreaterThanOrEqual(2);
    expect(Object.keys(all).sort()).toEqual(['inProgress', 'open', 'repeatedOpen', 'resolved', 'unassigned']);
    // Deleted farmers are left out.
    await prisma.farmerProfile.update({ where: { id: mine.id }, data: { deletedAt: new Date() } });
    expect(await list('', owner)).toEqual([]);
    expect((await call('get', `/support-tickets/${m.ticketId}`)).status).toBe(404);
    // No permission.
    const nobody = await createUser({ 'farmers:list': 'ALL' });
    expect((await call('get', '/support-tickets', undefined, nobody)).status).toBe(403);
    expect((await call('get', '/support-tickets/counts', undefined, nobody)).status).toBe(403);
  });

  it('export CSV (same filters, Repeated column) needs support_tickets:export and is audited', async () => {
    const f = await appFarmer();
    await complaint(f);
    await complaint(f);
    const t = await complaint(f);
    const exporter = await createUser({ 'support_tickets:export': 'ALL' });
    const res = await api().get(`${P}/support-tickets/export?format=csv&farmerId=${f.id}`).set(bearer(exporter.token));
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/csv');
    expect(res.headers['content-disposition']).toContain(`support-tickets-${day().replace(/-/g, '')}.csv`);
    const lines = res.text.split('\r\n').filter(Boolean);
    expect(lines[0]!.charCodeAt(0)).toBe(0xfeff);
    expect(lines[0]).toContain('Ticket No,Created,Request type,Type,Subject,Status,Route,Farmer ID');
    expect(lines[0]).toContain('Repeated,Repeat count');
    expect(lines).toHaveLength(4);
    expect(lines.find((l) => l.startsWith(t.ticketNo))).toContain(',Yes,3,');
    expect(await prisma.auditLog.count({ where: { actorId: exporter.user.id, action: 'SUPPORT_TICKETS_EXPORTED' } })).toBe(1);
    expect((await call('get', '/support-tickets/export?format=csv')).status).toBe(200);
    expect((await call('get', '/support-tickets/export')).status).toBe(422);
    const lister = await createUser({ 'support_tickets:list': 'ALL' });
    expect((await call('get', '/support-tickets/export?format=csv', undefined, lister)).status).toBe(403);
  });

  it('type rules: every complaint / query type with its rule; PUT validates and upserts', async () => {
    const c = await ctx();
    const rules =
      await get<{ typeId: string; requestType: string; name: string; isActive: boolean; route: string; photoRequired: boolean }[]>(
        '/support-ticket-types',
      );
    expect(rules.find((r) => r.typeId === c.cropQuery.id)).toEqual({
      typeId: c.cropQuery.id,
      requestType: 'QUERY',
      name: c.cropQuery.name,
      isActive: true,
      route: 'CROP_EXPERT',
      photoRequired: true,
    });
    expect(rules.find((r) => r.typeId === c.complaint.id)).toMatchObject({
      requestType: 'COMPLAINT',
      route: 'CENTRAL',
      photoRequired: false,
    });
    const firstQuery = rules.findIndex((r) => r.requestType === 'QUERY');
    expect(rules.slice(0, firstQuery).every((r) => r.requestType === 'COMPLAINT')).toBe(true);

    const wrong = await call('put', '/support-ticket-types', { rules: [{ typeId: c.season.id, route: 'OFFICER', photoRequired: false }] });
    expect(wrong.status).toBe(422);
    expect(wrong.body.error.details[0].field).toBe('body.rules.0.typeId');
    expect((await call('put', '/support-ticket-types', { rules: [] })).status).toBe(422);
    const dup = { typeId: c.complaint2.id, route: 'OFFICER', photoRequired: false };
    expect((await call('put', '/support-ticket-types', { rules: [dup, dup] })).status).toBe(422);
    const lister = await createUser({ 'support_tickets:list': 'ALL' });
    expect((await call('put', '/support-ticket-types', { rules: [dup] }, lister)).status).toBe(403);
    expect((await call('get', '/support-ticket-types', undefined, lister)).status).toBe(200);

    const saved = await call('put', '/support-ticket-types', {
      rules: [{ typeId: c.complaint2.id, route: 'CROP_EXPERT', photoRequired: true }],
    });
    expect(saved.status).toBe(200);
    expect(saved.body.data.find((r: { typeId: string }) => r.typeId === c.complaint2.id)).toMatchObject({
      route: 'CROP_EXPERT',
      photoRequired: true,
    });
    const audit = await prisma.auditLog.findFirstOrThrow({
      where: { action: 'SUPPORT_TYPE_RULES_UPDATED' },
      orderBy: { createdAt: 'desc' },
    });
    expect(audit.oldValues).toEqual({ rules: [{ typeId: c.complaint2.id, route: 'CENTRAL', photoRequired: false }] });
    const back = await call('put', '/support-ticket-types', {
      rules: [{ typeId: c.complaint2.id, route: 'CENTRAL', photoRequired: false }],
    });
    expect(back.status).toBe(200);
  });

  it('farmer record Support tab: farmers:view and support_tickets:list, every status, newest first', async () => {
    const f = await appFarmer();
    const a = await complaint(f);
    const b = await complaint(f);
    expect(
      (await call('patch', `/support-tickets/${a.ticketId}/status`, { status: 'CLOSED', note: 'Closed during the test.' })).status,
    ).toBe(200);
    const both = await createUser({ 'farmers:view': 'ALL', 'support_tickets:list': 'ALL' });
    const viewOnly = await createUser({ 'farmers:view': 'ALL' });
    const ownBoth = await createUser({ 'farmers:view': 'OWN', 'support_tickets:list': 'ALL' });
    const res = await call('get', `/farmers/${f.id}/tickets`, undefined, both);
    expect(res.status).toBe(200);
    expect(res.body.data.map((x: { id: string; status: string }) => [x.id, x.status])).toEqual([
      [b.ticketId, 'OPEN'],
      [a.ticketId, 'CLOSED'],
    ]);
    expect((await call('get', `/farmers/${f.id}/tickets`, undefined, viewOnly)).status).toBe(403);
    expect((await call('get', `/farmers/${f.id}/tickets`, undefined, ownBoth)).status).toBe(403);
    expect((await call('get', `/farmers/00000000-0000-4000-8000-000000000000/tickets`, undefined, both)).status).toBe(404);
  });
});

describe('Auto-close job and the Admin Panel inbox', () => {
  it('closes RESOLVED tickets after support.autoCloseDays (AUTO_CLOSED history); once per IST day', async () => {
    const f = await appFarmer();
    const old = await complaint(f);
    const recent = await complaint(f);
    for (const t of [old, recent])
      expect(
        (await call('patch', `/support-tickets/${t.ticketId}/status`, { status: 'RESOLVED', note: 'Resolved during the test.' })).status,
      ).toBe(200);
    await prisma.supportTicket.update({ where: { id: old.ticketId }, data: { resolvedAt: daysAgo(8) } });
    await prisma.supportTicket.update({ where: { id: recent.ticketId }, data: { resolvedAt: daysAgo(2) } });

    const r = await autoCloseResolvedTickets();
    expect(r.closed).toBeGreaterThanOrEqual(1);
    expect(await prisma.supportTicket.findUniqueOrThrow({ where: { id: old.ticketId } })).toMatchObject({
      status: 'CLOSED',
      closeReason: 'Closed automatically 7 days after it was resolved',
      closedById: null,
    });
    expect((await prisma.supportTicket.findUniqueOrThrow({ where: { id: recent.ticketId } })).status).toBe('RESOLVED');
    const ev = await prisma.ticketEvent.findFirstOrThrow({ where: { ticketId: old.ticketId, event: 'AUTO_CLOSED' } });
    expect(ev).toMatchObject({ fromValue: 'RESOLVED', toValue: 'CLOSED', actorId: null });

    // The tick: once per IST day (a later day closes the recent one at 3 days with autoCloseDays 1).
    await setting('support.autoCloseDays', 1);
    try {
      const later = new Date(Date.now() + 40 * 86_400_000);
      await runSupportJobs(later);
      expect((await prisma.supportTicket.findUniqueOrThrow({ where: { id: recent.ticketId } })).status).toBe('CLOSED');
      const run = await prisma.jobRun.findUniqueOrThrow({
        where: { key: `support-autoclose:${new Date(later.getTime() + 330 * 60_000).toISOString().slice(0, 10)}` },
      });
      expect(run.result).toMatchObject({ closed: expect.any(Number) });
      await runSupportJobs(later); // already done today: no error, nothing to do
    } finally {
      await setting('support.autoCloseDays', 7);
    }
  });

  it('recipients(): key holders (ALL, or OWN for the owner), Super Admins; never inactive users or app users', async () => {
    const all = await createUser({ 'support_tickets:list': 'ALL' });
    const own = await createUser({ 'support_tickets:list': 'OWN' });
    const inactive = await createUser({ 'support_tickets:list': 'ALL' });
    await prisma.user.update({ where: { id: inactive.user.id }, data: { isActive: false } });
    const appUser = await createUser({ 'support_tickets:list': 'ALL' });
    const farmerRole = await prisma.role.findUniqueOrThrow({ where: { code: 'FARMER' } });
    await prisma.userRole.create({ data: { userId: appUser.user.id, roleId: farmerRole.id } });
    const admin = await superAdmin();

    const r = await recipients('support_tickets:list');
    expect(r).toEqual(expect.arrayContaining([all.user.id, admin.user.id]));
    for (const u of [own, inactive, appUser]) expect(r).not.toContain(u.user.id);
    expect(await recipients('support_tickets:list', prisma, { ownerId: own.user.id })).toContain(own.user.id);
    expect(await recipients('support_tickets:export')).not.toContain(all.user.id);
    // Several keys: every key is needed (each with its own scope); keys may come from different roles.
    const both = ['support_tickets:list', 'support_tickets:view'];
    const split = await createUser({ 'support_tickets:list': 'ALL', 'support_tickets:view': 'OWN' });
    const twoRoles = await createUser({ 'support_tickets:list': 'ALL' });
    await prisma.userRole.create({
      data: { userId: twoRoles.user.id, roleId: (await createRole({ 'support_tickets:view': 'ALL' })).id },
    });
    const r2 = await recipients(both);
    expect(r2).toEqual(expect.arrayContaining([twoRoles.user.id, admin.user.id]));
    for (const u of [all, own, split, inactive, appUser]) expect(r2).not.toContain(u.user.id);
    expect(await recipients(both, prisma, { ownerId: split.user.id })).toContain(split.user.id);
    expect(await recipients(both, prisma, { ownerId: own.user.id })).not.toContain(own.user.id);
  });

  it('ADMIN app: templates listed and editable; campaigns refuse app ADMIN (422 body.app)', async () => {
    const templates = await get<{ code: string; app: string }[]>('/notification-templates');
    const admin = templates.filter((t) => t.app === 'ADMIN').map((t) => t.code);
    expect(admin.sort()).toEqual([
      'COMPANY_ORDER_ADMIN', // step 17
      'CROSS_AREA_SALE_ALERT_ADMIN', // step 19
      'DEALER_ENQUIRY_ADMIN', // step 19
      'DISTRIBUTOR_QUERY_ADMIN',
      'DISTRIBUTOR_SUBORDINATE_ADDED_ADMIN', // Distributor App D2.4
      'DISTRIBUTOR_TASK_REPORT_ADMIN', // step 18a
      'FARMER_ASSIGNMENT_CHANGED_ADMIN', // Farmer App profile (F2.2 / F2.5 / F2.6)
      'FARMER_SALE_AREA_ALERT_ADMIN', // step 17
      'FARM_VISIT_LOCATION_MISMATCH_ADMIN', // step 18b
      'NEW_FARMER_ADMIN', // Q112: farmer self-registration (F1.3)
      'OFFICER_TASK_OVERDUE_ADMIN', // step 18a
      'ORDER_AWAITING_RESPONSE_ADMIN', // Q194: unanswered Company orders
      'REPEATED_COMPLAINT_ADMIN',
      'REPORT_EXPORT_FAILED_ADMIN', // step 20
      'REPORT_EXPORT_READY_ADMIN', // step 20
      'TICKET_ASSIGNED_ADMIN',
      'TICKET_FARMER_REPLIED_ADMIN',
      'WEEKLY_REPORT_SUBMITTED_ADMIN', // step 18b
    ]);
    expect(
      templates.filter((t) => ['TICKET_CREATED', 'TICKET_RESPONDED', 'TICKET_RESOLVED'].includes(t.code)).every((t) => t.app === 'FARMER'),
    ).toBe(true);
    const edited = await call('put', '/notification-templates/TICKET_ASSIGNED_ADMIN', {
      title: { en: 'Assigned: {{ticketNo}}' },
      message: { en: 'Ticket {{ticketNo}} is yours now.' },
    });
    expect(edited.status).toBe(200);
    expect(edited.body.data).toMatchObject({ app: 'ADMIN', title: { en: 'Assigned: {{ticketNo}}' } });
    // Back to the default text.
    expect(
      (
        await call('put', '/notification-templates/TICKET_ASSIGNED_ADMIN', {
          title: { en: 'Ticket {{ticketNo}} assigned to you' },
          message: { en: 'Support ticket {{ticketNo}} is now assigned to you.' },
        })
      ).status,
    ).toBe(200);

    const audience = { mode: 'ALL' };
    const preview = await call('post', '/notifications/preview', { app: 'ADMIN', audience });
    expect(preview.status).toBe(422);
    expect(preview.body.error.details[0].field).toBe('body.app');
    const send = await call('post', '/notifications', {
      app: 'ADMIN',
      audience,
      title: 'Hello team',
      message: 'A message for the admins.',
    });
    expect(send.status).toBe(422);
    expect(send.body.error.details[0].field).toBe('body.app');
  });
});
