import { describe, expect, it } from 'vitest';
import { api, bearer, createUser, P, prisma, superAdmin, uid, type Session } from '../helpers/api';
import { notificationsService } from '../../src/modules/notifications/notifications.service';
import { istNow, sendFarmerBirthdays } from '../../src/modules/notifications/notifications.jobs';

/** File uploads and the notification engine (Admin Panel step 5). */

const PDF = Buffer.from('%PDF-1.4\n% test file\n');
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const digits = () => String(Math.floor(Math.random() * 1e9)).padStart(9, '1');

async function upload(s: Session, purpose: string, fileName: string, mimeType: string, bytes: Buffer) {
  const pre = await api().post(`${P}/uploads/presign`).set(bearer(s.token)).send({ purpose, fileName, mimeType, sizeBytes: bytes.length });
  if (pre.status !== 200) return { pre };
  const path = new URL(pre.body.data.uploadUrl).pathname;
  const put = await api().put(path).set('Content-Type', mimeType).send(bytes);
  return { pre, put, fileKey: pre.body.data.fileKey as string, path };
}

/** A village with two farmers: one with an app login, one without. */
async function village() {
  const admin = await superAdmin();
  const post = async (body: Record<string, unknown>) => (await api().post(`${P}/locations`).set(bearer(admin.token)).send(body)).body.data;
  const s = uid();
  const state = await post({ level: 'STATE', name: `NState ${s}` });
  const district = await post({ parentId: state.id, level: 'DISTRICT', name: `ND ${s}` });
  const taluka = await post({ parentId: district.id, level: 'TALUKA', name: `NT ${s}` });
  const v = await post({ parentId: taluka.id, level: 'VILLAGE', name: `NV ${s}` });
  const farmerRole = await prisma.role.findUniqueOrThrow({ where: { code: 'FARMER' } });
  const farmerUser = await createUser(null, { roleIds: [farmerRole.id] });
  const mk = async (firstName: string) =>
    (
      await api()
        .post(`${P}/farmers`)
        .set(bearer(admin.token))
        .send({ firstName, mobile: `9${digits()}`, villageId: v.id })
    ).body.data;
  const linked = await mk('Ganesh');
  await mk('Offline');
  const userId = (await prisma.user.findFirstOrThrow({ where: { email: farmerUser.user.email } })).id;
  expect((await api().put(`${P}/farmers/${linked.id}/user`).set(bearer(admin.token)).send({ userId })).status).toBe(200);
  return { admin, taluka, village: v, farmer: linked, farmerUser, userId };
}

describe('File uploads (SCT)', () => {
  it('presign → PUT → open through a short-lived link; checks type, bytes and size', async () => {
    const admin = await superAdmin();
    const ok = await upload(admin, 'NOTIFICATION_ATTACHMENT', 'advisory.pdf', 'application/pdf', PDF);
    expect(ok.pre.body.data).toMatchObject({ method: 'PUT', expiresInSec: 600 });
    expect(ok.put!.status).toBe(200);
    expect((await api().put(ok.path!).set('Content-Type', 'application/pdf').send(PDF)).status).toBe(400); // only once
    expect(
      (
        await api()
          .put(ok.path!.slice(0, -3) + 'abc')
          .send(PDF)
      ).status,
    ).toBe(403); // tampered token

    // Wrong type for the purpose, renamed file, too large.
    expect((await upload(admin, 'NOTIFICATION_IMAGE', 'a.pdf', 'application/pdf', PDF)).pre.status).toBe(400);
    expect((await upload(admin, 'NOTIFICATION_IMAGE', 'fake.png', 'image/png', PDF)).put!.status).toBe(400);
    const big = await api()
      .post(`${P}/uploads/presign`)
      .set(bearer(admin.token))
      .send({ purpose: 'NOTIFICATION_IMAGE', fileName: 'a.png', mimeType: 'image/png', sizeBytes: 60 * 1024 * 1024 });
    expect(big.status).toBe(400);

    // The uploader may open it; another user may not.
    const link = await api().get(`${P}/files/url`).query({ fileKey: ok.fileKey }).set(bearer(admin.token));
    expect(link.status).toBe(200);
    const file = await api().get(new URL(link.body.data.url).pathname).buffer(true);
    expect(file.status).toBe(200);
    expect(file.headers['content-type']).toContain('application/pdf');
    const other = await createUser({ 'locations:list': 'ALL' });
    expect((await api().get(`${P}/files/url`).query({ fileKey: ok.fileKey }).set(bearer(other.token))).status).toBe(404);
  });

  it('the purpose decides who may upload', async () => {
    const plain = await createUser({ 'locations:list': 'ALL' });
    expect((await upload(plain, 'NOTIFICATION_ATTACHMENT', 'a.pdf', 'application/pdf', PDF)).pre.status).toBe(403);
    const farmer = await createUser(null, { roleIds: [(await prisma.role.findUniqueOrThrow({ where: { code: 'FARMER' } })).id] });
    expect((await upload(farmer, 'FARM_PHOTO', 'farm.png', 'image/png', PNG)).put!.status).toBe(200);
    expect((await upload(farmer, 'WEEKLY_REPORT_DOC', 'w.pdf', 'application/pdf', PDF)).pre.status).toBe(403);
  });
});

describe('Admin notifications (SCT)', () => {
  it('counts the audience, sends with an attachment, and the farmer reads it in the Notification Centre', async () => {
    const { admin, taluka, farmerUser } = await village();
    const audience = { mode: 'FILTERED', locationIds: [taluka.id], tierIds: [] };
    const preview = await api().post(`${P}/notifications/preview`).set(bearer(admin.token)).send({ app: 'FARMER', audience });
    expect(preview.body.data).toEqual({ matched: 2, reachable: 1, withoutLogin: 1 });

    const file = await upload(admin, 'NOTIFICATION_ATTACHMENT', 'advisory.pdf', 'application/pdf', PDF);
    const sent = await api()
      .post(`${P}/notifications`)
      .set(bearer(admin.token))
      .send({ app: 'FARMER', audience, title: 'Rain alert', message: 'Heavy rain expected. Delay spraying.', attachments: [file.fileKey] });
    expect(sent.status).toBe(201);
    expect(sent.body.data).toMatchObject({ status: 'SENT', recipientCount: 1, attachments: [{ name: 'advisory.pdf' }] });

    const me = (path = '') => api().get(`${P}/notification-centre${path}`).set(bearer(farmerUser.token));
    expect((await me('/unread-count')).body.data.count).toBe(1);
    const list = await me();
    expect(list.body.data[0]).toMatchObject({ type: 'ADMIN_MESSAGE', title: 'Rain alert', isRead: false, hasAttachments: true });
    const one = await me(`/${list.body.data[0].id}`);
    expect(one.body.data.attachments[0].fileKey).toBe(file.fileKey);
    // A recipient may open the attachment.
    expect((await api().get(`${P}/files/url`).query({ fileKey: file.fileKey }).set(bearer(farmerUser.token))).status).toBe(200);
    const read = await api().patch(`${P}/notification-centre/${list.body.data[0].id}/read`).set(bearer(farmerUser.token));
    expect(read.body.data.count).toBe(0);
    // The file cannot be reused, and the admin sees the read status.
    const again = await api()
      .post(`${P}/notifications`)
      .set(bearer(admin.token))
      .send({ app: 'FARMER', audience, title: 'Again', message: 'Same file again here.', attachments: [file.fileKey] });
    expect(again.status).toBe(400);
    const history = await api().get(`${P}/notifications/${sent.body.data.id}`).set(bearer(admin.token));
    expect(history.body.data).toMatchObject({ readCount: 1, recipients: [{ readAt: expect.any(String) }] });
    // Someone else's notification is not visible.
    expect((await api().get(`${P}/notification-centre/${list.body.data[0].id}`).set(bearer(admin.token))).status).toBe(404);
  });

  it('applies the per-app rules', async () => {
    const { admin, farmer } = await village();
    const send = (body: Record<string, unknown>) =>
      api()
        .post(`${P}/notifications`)
        .set(bearer(admin.token))
        .send({
          app: 'FARMER',
          audience: { mode: 'SELECTED', profileIds: [farmer.id] },
          title: 'Hello there',
          message: 'A message for you.',
          ...body,
        });
    expect((await send({ app: 'DISTRIBUTOR', title: 'x'.repeat(81) })).status).toBe(400);
    expect((await send({ link: { screen: 'EDU_CONTENT' } })).status).toBe(400);
    expect((await send({ scheduleAt: new Date(Date.now() - 60_000).toISOString() })).status).toBe(400);
    expect((await send({ audience: { mode: 'SELECTED', profileIds: [] } })).status).toBe(422);
    const noLogin = await prisma.farmerProfile.findFirstOrThrow({ where: { villageId: farmer.villageId, userId: null } });
    expect((await send({ audience: { mode: 'SELECTED', profileIds: [noLogin.id] } })).status).toBe(400);
    const plain = await createUser({ 'notifications:list': 'ALL' });
    expect((await api().post(`${P}/notifications`).set(bearer(plain.token)).send({})).status).toBe(403);
  });

  it('schedules, cancels, and sends when the time comes', async () => {
    const { admin, farmer, userId } = await village();
    const later = new Date(Date.now() + 10 * 60_000).toISOString();
    const tag = uid();
    const send = (title: string) =>
      api()
        .post(`${P}/notifications`)
        .set(bearer(admin.token))
        .send({
          app: 'FARMER',
          audience: { mode: 'SELECTED', profileIds: [farmer.id] },
          title: `${title} ${tag}`,
          message: 'Meeting tomorrow at 10.',
          scheduleAt: later,
        });
    const a = await send('Cancelled one');
    expect(a.body.data.status).toBe('SCHEDULED');
    expect(
      (await api().post(`${P}/notifications/${a.body.data.id}/cancel`).set(bearer(admin.token)).send({ reason: 'Wrong date' })).body.data
        .status,
    ).toBe('CANCELLED');
    expect(
      (await api().post(`${P}/notifications/${a.body.data.id}/cancel`).set(bearer(admin.token)).send({ reason: 'Again' })).status,
    ).toBe(400);

    const b = await send('Scheduled one');
    await prisma.notificationCampaign.update({ where: { id: b.body.data.id }, data: { scheduleAt: new Date(Date.now() - 1000) } });
    await notificationsService.sendDue();
    expect((await prisma.notificationCampaign.findUniqueOrThrow({ where: { id: b.body.data.id } })).status).toBe('SENT');
    expect(await prisma.notification.count({ where: { userId, campaignId: b.body.data.id } })).toBe(1);
    expect(await prisma.notification.count({ where: { userId, campaignId: a.body.data.id } })).toBe(0);
    // The list: newest first.
    const listed = await api().get(`${P}/notifications`).query({ search: tag }).set(bearer(admin.token));
    expect(listed.body.data.map((c: { id: string }) => c.id)).toEqual([b.body.data.id, a.body.data.id]);
  });
});

describe('Notification templates (SCT)', () => {
  it('edits text in 3 languages, checks placeholders, and the birthday job uses it', async () => {
    const admin = await superAdmin();
    const list = await api().get(`${P}/notification-templates`).set(bearer(admin.token));
    expect(list.body.data.map((t: { code: string }) => t.code)).toContain('BIRTHDAY_FARMER');
    const put = (body: Record<string, unknown>) =>
      api().put(`${P}/notification-templates/BIRTHDAY_FARMER`).set(bearer(admin.token)).send(body);
    expect((await put({ title: { en: 'Hi {{village}}' } })).status).toBe(400);
    expect((await put({ title: { en: '' } })).status).toBe(400);
    const saved = await put({ title: { en: 'Happy Birthday, {{name}}!', mr: 'वाढदिवसाच्या शुभेच्छा, {{name}}!' } });
    expect(saved.status).toBe(200);
    expect(await prisma.auditLog.count({ where: { action: 'NOTIFICATION_TEMPLATE_UPDATED' } })).toBeGreaterThan(0);

    const { farmer, farmerUser, userId } = await village();
    const now = new Date();
    const { month, day } = istNow(now);
    await prisma.farmerProfile.update({ where: { id: farmer.id }, data: { dateOfBirth: new Date(Date.UTC(1990, month - 1, day)) } });
    await sendFarmerBirthdays(now);
    const n = await prisma.notification.findFirstOrThrow({ where: { userId, type: 'BIRTHDAY_FARMER' } });
    expect(n.title).toBe('Happy Birthday, Ganesh!');
    const mr = await api().get(`${P}/notification-centre/${n.id}`).query({ lang: 'mr' }).set(bearer(farmerUser.token));
    expect(mr.body.data.title).toBe('वाढदिवसाच्या शुभेच्छा, Ganesh!');

    // Switched off: nothing is sent.
    await put({ isActive: false });
    await prisma.notification.deleteMany({ where: { userId } });
    await sendFarmerBirthdays(now);
    expect(await prisma.notification.count({ where: { userId } })).toBe(0);
    await put({ isActive: true });
  });

  it('tells the farmer when their "Other" village is added', async () => {
    const { admin, taluka, farmer, userId } = await village();
    const r = await api()
      .post(`${P}/other-villages`)
      .set(bearer(admin.token))
      .send({ talukaId: taluka.id, name: `Wadi ${uid()}`, farmerId: farmer.id });
    await api().post(`${P}/other-villages/${r.body.data.id}/add`).set(bearer(admin.token)).send({});
    const n = await prisma.notification.findFirstOrThrow({ where: { userId, type: 'VILLAGE_ADDED' } });
    expect(n.message).toContain(r.body.data.name);
  });
});
