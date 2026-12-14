/**
 * DEMO / TEST location seeder (not production data): Maharashtra → 6 Divisions → 10 Districts → 3 Talukas each
 * → 3 Villages each. Names are real places; coordinates are approximate (taluka town ± a small offset); LGD codes
 * are TEST codes (9xxxxx), not government codes. Districts already directly under the State are moved into their
 * Division (demo data only).
 * Idempotent: finds by name under the same parent (case-insensitive) and creates only what is missing.
 * Run: npm run db:seed:demo-locations   (or: npx tsx prisma/seeders/demoLocations.ts)
 * Not part of `db:seed` / `db:seed:sct` and not run by the tests.
 */
import { PrismaClient, type LocationLevel } from '@prisma/client';

const prisma = new PrismaClient();

type Taluka = { name: string; lat: number; lng: number; villages: string[] };
const DATA: Record<string, Taluka[]> = {
  Nashik: [
    { name: 'Niphad', lat: 20.08, lng: 74.11, villages: ['Pimpalgaon Baswant', 'Lasalgaon', 'Ozar'] },
    { name: 'Sinnar', lat: 19.85, lng: 74.0, villages: ['Wavi', 'Nandur Shingote', 'Dodi'] },
    { name: 'Dindori', lat: 20.2, lng: 73.83, villages: ['Vani', 'Mohadi', 'Janori'] },
  ],
  Beed: [
    { name: 'Georai', lat: 19.26, lng: 75.75, villages: ['Talwada', 'Madalmohi', 'Umapur'] },
    { name: 'Majalgaon', lat: 19.15, lng: 76.21, villages: ['Talkhed', 'Nitrud', 'Dindrud'] },
    { name: 'Ashti', lat: 18.8, lng: 75.18, villages: ['Kada', 'Dhamangaon', 'Doithan'] },
  ],
  Satara: [
    { name: 'Karad', lat: 17.28, lng: 74.18, villages: ['Umbraj', 'Malkapur', 'Masur'] },
    { name: 'Wai', lat: 17.95, lng: 73.89, villages: ['Bavdhan', 'Bhuinj', 'Pachwad'] },
    { name: 'Koregaon', lat: 17.7, lng: 74.17, villages: ['Rahimatpur', 'Wathar Station', 'Pimpode Budruk'] },
  ],
  Pune: [
    { name: 'Baramati', lat: 18.15, lng: 74.58, villages: ['Malegaon Budruk', 'Supe', 'Morgaon'] },
    { name: 'Junnar', lat: 19.2, lng: 73.88, villages: ['Narayangaon', 'Otur', 'Ozar'] },
    { name: 'Indapur', lat: 18.12, lng: 75.02, villages: ['Bhigwan', 'Walchandnagar', 'Nimgaon Ketki'] },
  ],
  Ahmednagar: [
    { name: 'Rahuri', lat: 19.39, lng: 74.65, villages: ['Deolali Pravara', 'Wambori', 'Takalimiya'] },
    { name: 'Sangamner', lat: 19.57, lng: 74.21, villages: ['Ashvi Budruk', 'Ghargaon', 'Talegaon Dighe'] },
    { name: 'Shrirampur', lat: 19.62, lng: 74.66, villages: ['Belapur', 'Takalibhan', 'Undirgaon'] },
  ],
  Solapur: [
    { name: 'Pandharpur', lat: 17.68, lng: 75.33, villages: ['Kasegaon', 'Bhalwani', 'Karkamb'] },
    { name: 'Mohol', lat: 17.81, lng: 75.65, villages: ['Kurul', 'Ankoli', 'Penur'] },
    { name: 'Barshi', lat: 18.23, lng: 75.69, villages: ['Vairag', 'Pangri', 'Agalgaon'] },
  ],
  Jalgaon: [
    { name: 'Chopda', lat: 21.25, lng: 75.3, villages: ['Adavad', 'Lasur', 'Dhanora'] },
    { name: 'Yawal', lat: 21.17, lng: 75.7, villages: ['Faizpur', 'Sakli', 'Kinhi'] },
    { name: 'Raver', lat: 21.24, lng: 76.03, villages: ['Savda', 'Nimbhora', 'Khiroda'] },
  ],
  Ratnagiri: [
    { name: 'Chiplun', lat: 17.53, lng: 73.52, villages: ['Sawarde', 'Kherdi', 'Alore'] },
    { name: 'Dapoli', lat: 17.76, lng: 73.19, villages: ['Harnai', 'Murud', 'Asud'] },
    { name: 'Rajapur', lat: 16.65, lng: 73.52, villages: ['Pachal', 'Onni', 'Jaitapur'] },
  ],
  Amravati: [
    { name: 'Achalpur', lat: 21.26, lng: 77.51, villages: ['Paratwada', 'Asegaon', 'Kandali'] },
    { name: 'Morshi', lat: 21.33, lng: 78.01, villages: ['Hiwarkhed', 'Nerpingalai', 'Ner'] },
    { name: 'Chandur Bazar', lat: 21.24, lng: 77.75, villages: ['Belora', 'Karajgaon', 'Sirasgaon'] },
  ],
  Nagpur: [
    { name: 'Katol', lat: 21.27, lng: 78.58, villages: ['Kondhali', 'Metpanjra', 'Yenwa'] },
    { name: 'Saoner', lat: 21.38, lng: 78.92, villages: ['Khapa', 'Patansaongi', 'Kelwad'] },
    { name: 'Ramtek', lat: 21.4, lng: 79.33, villages: ['Mansar', 'Nagardhan', 'Deolapar'] },
  ],
};

/** Maharashtra's 6 revenue divisions and the demo districts that belong to each. */
const DIVISIONS: Record<string, string[]> = {
  Konkan: ['Ratnagiri'],
  Pune: ['Pune', 'Satara', 'Solapur'],
  Nashik: ['Nashik', 'Ahmednagar', 'Jalgaon'],
  'Chhatrapati Sambhajinagar': ['Beed'],
  Amravati: ['Amravati'],
  Nagpur: ['Nagpur'],
};
const OFFSETS: [number, number][] = [
  [0.03, 0.02],
  [-0.02, 0.04],
  [0.01, -0.03],
];

const created = { STATE: 0, DIVISION: 0, DISTRICT: 0, TALUKA: 0, VILLAGE: 0, districtsMovedUnderDivision: 0 };

async function findOrCreate(
  parentId: string | null,
  level: LocationLevel,
  name: string,
  extra: { code?: string; latitude?: number; longitude?: number } = {},
) {
  const found = await prisma.location.findFirst({
    where: { parentId, level, deletedAt: null, name: { equals: name, mode: 'insensitive' } },
  });
  if (found) return found;
  if (level in created) created[level as keyof typeof created] += 1;
  return prisma.location.create({ data: { parentId, level, name, isActive: true, ...extra } });
}

async function nextTestCode(): Promise<() => Promise<string>> {
  let n = 900000;
  return async () => {
    for (;;) {
      n += 1;
      const code = String(n);
      const clash = await prisma.location.findFirst({ where: { level: 'VILLAGE', code, deletedAt: null }, select: { id: true } });
      if (!clash) return code;
    }
  };
}

async function main() {
  const state = await findOrCreate(null, 'STATE', 'Maharashtra');
  const code = await nextTestCode();
  const divisionOf: Record<string, string> = {};
  const districtWhere = (name: string) => ({
    level: 'DISTRICT' as const,
    deletedAt: null,
    name: { equals: name, mode: 'insensitive' as const },
    OR: [{ parentId: state.id }, { parent: { parentId: state.id, level: 'DIVISION' as const } }],
  });
  for (const [divisionName, districts] of Object.entries(DIVISIONS)) {
    let division = await prisma.location.findFirst({
      where: { parentId: state.id, level: 'DIVISION', deletedAt: null, name: { equals: divisionName, mode: 'insensitive' } },
    });
    if (!division) {
      // Names are unique among siblings of any level, so a District with the same name directly under the State
      // (e.g. Pune) blocks the Division: create it under a temporary name, move its districts in, then rename it.
      division = await prisma.location.create({
        data: { parentId: state.id, level: 'DIVISION', name: `${divisionName} (division setup)`, isActive: true },
      });
      created.DIVISION += 1;
      for (const d of districts) {
        const existing = await prisma.location.findFirst({ where: districtWhere(d) });
        if (existing && existing.parentId !== division.id) {
          await prisma.location.update({ where: { id: existing.id }, data: { parentId: division.id } });
          created.districtsMovedUnderDivision += 1;
        }
      }
      division = await prisma.location.update({ where: { id: division.id }, data: { name: divisionName } });
    }
    for (const d of districts) divisionOf[d] = division.id;
  }
  for (const [districtName, talukas] of Object.entries(DATA)) {
    const divisionId = divisionOf[districtName] ?? state.id;
    // A district may already exist directly under the State or under one of its Divisions.
    const existing = await prisma.location.findFirst({ where: districtWhere(districtName) });
    let district = existing ?? (await findOrCreate(divisionId, 'DISTRICT', districtName));
    if (district.parentId !== divisionId) {
      // Demo data only: move a district that sits directly under the State into its Division.
      district = await prisma.location.update({ where: { id: district.id }, data: { parentId: divisionId } });
      created.districtsMovedUnderDivision += 1;
    }
    for (const t of talukas) {
      const taluka = await findOrCreate(district.id, 'TALUKA', t.name);
      for (const [i, v] of t.villages.entries()) {
        const has = await prisma.location.findFirst({
          where: { parentId: taluka.id, level: 'VILLAGE', deletedAt: null, name: { equals: v, mode: 'insensitive' } },
          select: { id: true },
        });
        if (has) continue;
        await findOrCreate(taluka.id, 'VILLAGE', v, {
          code: await code(),
          latitude: Number((t.lat + OFFSETS[i]![0]).toFixed(6)),
          longitude: Number((t.lng + OFFSETS[i]![1]).toFixed(6)),
        });
      }
    }
  }
  console.log('Demo locations created:', created);
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
