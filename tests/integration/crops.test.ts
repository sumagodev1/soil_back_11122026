import { describe, expect, it } from 'vitest';
import { api, bearer, createUser, P, prisma, superAdmin, uid } from '../helpers/api';

/** Step 10: Crop, Crop Variety, Crop Stage masters and the Crop-wise Schedule Master. */

async function call(method: 'get' | 'post' | 'put' | 'patch' | 'delete', path: string, body?: unknown, token?: string) {
  const t = token ?? (await superAdmin()).token;
  const r = api()[method](`${P}${path}`).set(bearer(t));
  return body === undefined ? r : r.send(body as object);
}
async function crop() {
  const r = await call('post', '/crops', { name: `Sugarcane ${uid()}`, translations: { mr: 'ऊस' }, isPerennial: true });
  expect(r.status).toBe(201);
  return r.body.data as { id: string; name: string };
}
const activity = (day: number, extra: Record<string, unknown> = {}) => ({
  title: { en: `Spraying day ${day}`, mr: 'फवारणी' },
  instructions: { en: 'Spray Soil Charger in the morning, 2 L per acre.' },
  dayOffset: day,
  ...extra,
});

describe('Crop masters (SCT)', () => {
  it('adds a crop with varieties and non-overlapping stages; values are deactivated, never deleted', async () => {
    const c = await crop();
    expect((await call('post', '/crops', { name: c.name.toLowerCase() })).status).toBe(409);
    const v = await call('post', `/crops/${c.id}/varieties`, { name: 'Co 86032' });
    expect(v.status).toBe(201);
    expect((await call('post', `/crops/${c.id}/varieties`, { name: 'CO 86032' })).status).toBe(409);
    expect((await call('post', `/crops/${c.id}/stages`, { name: 'Germination', startDay: 0, endDay: 35 })).status).toBe(201);
    expect((await call('post', `/crops/${c.id}/stages`, { name: 'Tillering', startDay: 30, endDay: 120 })).status).toBe(400);
    expect((await call('post', `/crops/${c.id}/stages`, { name: 'Bad', startDay: 50, endDay: 40 })).status).toBe(422);
    const ok = await call('post', `/crops/${c.id}/stages`, { name: 'Tillering', startDay: 36, endDay: 120 });
    expect(ok.body.data.stages.map((s: { name: string }) => s.name)).toEqual(['Germination', 'Tillering']);
    const varietyId = v.body.data.varieties[0].id;
    expect((await call('patch', `/crops/${c.id}/varieties/${varietyId}/status`, { isActive: false })).body.data.varieties[0].isActive).toBe(
      false,
    );
    expect((await call('patch', `/crops/${c.id}/status`, { isActive: false })).body.data.isActive).toBe(false);
    expect((await call('get', '/crops?status=inactive')).body.data.map((x: { id: string }) => x.id)).toContain(c.id);
  });

  it('sort=newest lists the newest crop first; the default keeps the list order (pickers)', async () => {
    const s = uid();
    const add = async (name: string, sortOrder: number) => (await call('post', '/crops', { name, sortOrder })).body.data.id as string;
    const first = await add(`Order A ${s}`, 1);
    const second = await add(`Order B ${s}`, 2);
    const ids = async (q: string) => (await call('get', `/crops?search=${s}${q}`)).body.data.map((x: { id: string }) => x.id);
    expect(await ids('&sort=newest')).toEqual([second, first]);
    expect(await ids('')).toEqual([first, second]);
  });
});

describe('Crop Schedule Master (SCT)', () => {
  it('drafts, publishes, and versions a schedule; only Super Admin writes', async () => {
    const c = await crop();
    const viewer = await createUser({ 'crop_schedules:list': 'ALL', 'crop_schedules:view': 'ALL' });
    expect((await call('post', '/crop-schedules', { cropId: c.id }, viewer.token)).status).toBe(403);
    const d = await call('post', '/crop-schedules', { cropId: c.id });
    expect(d.status).toBe(201);
    expect(d.body.data).toMatchObject({ version: 1, status: 'DRAFT', activities: [] });
    expect((await call('post', '/crop-schedules', { cropId: c.id })).status).toBe(409);
    const id = d.body.data.id;
    expect((await call('post', `/crop-schedules/${id}/publish`, {})).status).toBe(400);
    expect((await call('post', `/crop-schedules/${id}/activities`, activity(1200))).status).toBe(422);
    expect((await call('post', `/crop-schedules/${id}/activities`, { ...activity(5), instructions: { en: 'short' } })).status).toBe(422);
    expect(
      (
        await call('post', `/crop-schedules/${id}/activities`, {
          ...activity(5),
          formFields: [{ label: { en: 'Product used' }, type: 'DROPDOWN', options: [{ value: 'a', label: 'A' }] }],
        })
      ).status,
    ).toBe(422);
    const a1 = await call('post', `/crop-schedules/${id}/activities`, {
      ...activity(15),
      completionWindow: 1,
      photoRequired: true,
      formFields: [
        { label: { en: 'Quantity (L)' }, type: 'NUMBER', required: true },
        { label: { en: 'Quantity (L)' }, type: 'TEXT' },
      ],
    });
    expect(a1.status).toBe(201);
    expect(a1.body.data.activities[0].formFields.map((f: { key: string }) => f.key)).toEqual(['quantity_l', 'quantity_l_2']);
    await call('post', `/crop-schedules/${id}/activities`, activity(0));
    const pub = await call('post', `/crop-schedules/${id}/publish`, {});
    expect(pub.body.data).toMatchObject({ status: 'PUBLISHED', durationDays: 16, applyToExisting: null });
    expect(pub.body.data.activities.map((a: { dayOffset: number }) => a.dayOffset)).toEqual([0, 15]);
    expect((await call('post', `/crop-schedules/${id}/activities`, activity(30))).status).toBe(400);

    // Editing a published schedule = a new draft version copied from it.
    const v2 = await call('post', '/crop-schedules', { cropId: c.id, notes: 'Add a late spraying' });
    expect(v2.body.data).toMatchObject({ version: 2, status: 'DRAFT', basedOnId: id });
    expect(v2.body.data.activities).toHaveLength(2);
    const v2id = v2.body.data.id;
    await call('post', `/crop-schedules/${v2id}/activities`, activity(60));
    expect((await call('post', `/crop-schedules/${v2id}/publish`, {})).status).toBe(400);
    expect((await call('post', `/crop-schedules/${v2id}/publish`, { applyToExisting: false })).body.data.applyToExisting).toBe(false);
    const versions = await call('get', `/crop-schedules/crop/${c.id}`, undefined, viewer.token);
    expect(versions.body.data.map((v: { status: string }) => v.status)).toEqual(['PUBLISHED', 'SUPERSEDED']);
    const overview = await call('get', '/crop-schedules', undefined, viewer.token);
    expect(overview.body.data.find((x: { id: string }) => x.id === c.id).published).toMatchObject({ version: 2, activityCount: 3 });
    expect(await prisma.auditLog.count({ where: { entityId: { in: [id, v2id] }, action: 'CROP_SCHEDULE_PUBLISHED' } })).toBe(2);

    const v3 = await call('post', '/crop-schedules', { cropId: c.id });
    expect((await call('delete', `/crop-schedules/${v3.body.data.id}`)).status).toBe(200);
  });
});
