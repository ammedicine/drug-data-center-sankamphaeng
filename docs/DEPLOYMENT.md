# DEPLOYMENT — Vercel + TiDB Cloud

## 1. TiDB Cloud

1. สร้าง cluster แล้วสร้าง database เช่น `sankamphaeng_drug`
2. สร้าง user เฉพาะแอป (สิทธิ์ SELECT/INSERT/UPDATE/DELETE บน database นั้น)
3. คัดลอก connection string (ต้องเป็น TLS)

```
DATABASE_URL=mysql://user:pass@gateway01.<region>.prod.aws.tidbcloud.com:4000/sankamphaeng_drug?ssl={"minVersion":"TLSv1.2"}
```

4. รัน migration จากเครื่อง dev:

```bash
npm run db:generate     # เมื่อแก้ schema
npm run db:migrate
```

5. สร้างผู้ดูแลคนแรก:

```bash
SEED_ADMIN_EMAIL=admin@example.org SEED_ADMIN_PASSWORD='<strong-password>' npm run db:seed
```

## 2. Environment variables (Vercel → Project → Settings → Environment Variables)

| ตัวแปร | ใช้ทำอะไร |
|---|---|
| `DATABASE_URL` | TiDB Cloud |
| `AUTH_SECRET` | เซ็น session JWT (>= 32 ตัวอักษร) |
| `AGENT_SIGNING_SECRET` | เข้ารหัส secret ของ Agent ที่เก็บใน DB |
| `AGENT_ENROLLMENT_SECRET` | สำรองไว้สำหรับ token รูปแบบอื่นในอนาคต |
| `API_BASE_URL` | ใช้ในเอกสาร/ตัวติดตั้ง Agent |
| `AGENT_SIGNATURE_MAX_SKEW_SECONDS` | ค่าเริ่มต้น 300 |
| `DATABASE_POOL_SIZE` | ค่าเริ่มต้น 5 (serverless ควรน้อย) |

สร้างไฟล์ค่าพร้อมวางลง Vercel ได้ด้วย:

```bash
npm run env:vercel     # เขียน .env.vercel (gitignored) จากค่าที่ใช้งานอยู่จริง
```

แล้วนำเนื้อหาไปวางที่ Vercel → Settings → Environment Variables (เลือกทั้ง Production และ Preview)
แม่แบบที่ commit ไว้คือ `.env.vercel.example`

**ข้อควรระวัง:** `AGENT_SIGNING_SECRET` ต้องเป็นค่าเดียวกับที่ใช้ตอน Agent ลงทะเบียน
ถ้าเปลี่ยน Agent ทุกเครื่องจะส่งข้อมูลไม่ได้และต้อง enroll ใหม่ ส่วน `AUTH_SECRET` เปลี่ยนได้
(ผลคือทุกคนต้องเข้าสู่ระบบใหม่)

สร้างค่าสุ่มเอง: `openssl rand -base64 48`

**ห้าม** ใส่ค่าจริงลง `.env.example` หรือ commit `.env`

## 3. Deploy

```bash
npm run lint && npm run typecheck && npm test && npm run build
git push        # Vercel build อัตโนมัติ
```

หมายเหตุสำหรับ Vercel:

- ทุกหน้าและทุก API เป็น `dynamic = "force-dynamic"` (ข้อมูลขึ้นกับ session)
- API ของ Agent ใช้ `runtime = "nodejs"` เพราะต้องใช้ `node:crypto` และ mysql2
- `/api/agent/sync/upload` ตั้ง `maxDuration = 60`
- **ห้ามใช้ filesystem ของ Vercel เก็บข้อมูลถาวร** — คิวอยู่ที่ Agent เท่านั้น

## 4. หลัง deploy — checklist

- [ ] เข้า `/login` ด้วยบัญชี seed ได้
- [ ] สร้าง Facility ที่ `/admin/facilities` (pcucode ต้องตรงกับ JHCIS ของแห่งนั้น)
- [ ] สร้าง Agent ที่ `/admin/agents` แล้วคัดลอก enrollment token
- [ ] ที่เครื่อง รพ.สต.: `doctor` → `enroll` → `sync --mode INITIAL`
- [ ] ตรวจ `/admin/monitoring` ว่า Agent ขึ้น ONLINE และ batch เป็น COMPLETED
- [ ] ตรวจ `/reports/drug-usage` ว่ามีข้อมูล
- [ ] ทดสอบ facility isolation: ผู้ใช้ รพ.สต. A ใส่ `?facility=<B>` ต้องได้ 403

### Agent UI closeout (2026-12-11)

เจ้าของอนุมัติ preview ของ `/admin/agents` และ `/sync` ตาม
[ลำดับและการแสดงสถานะ Agent บนเว็บ](SYNC.md#ลำดับและการแสดงสถานะ-agent-บนเว็บ)
ผลตรวจ Local จากข้อมูลจำลอง ได้แก่ focused tests 19/19, lint, typecheck และ production build ผ่าน
ตรวจ Chromium ที่ความกว้าง 390, 768, 1366, 1920 และ 2560 px โดยทดสอบตำแหน่งแถวหลัง heartbeat,
focus และ scroll, ช่วงวันที่และ dialog, การส่ง action ไปยัง Agent ที่เลือก และสิทธิ์ตามบทบาท
ตรวจบน development preview ใหม่แล้วไม่พบ Next.js issue ที่รายงานซ้ำในรอบนี้

Release นี้เปลี่ยนเฉพาะ Central UI, กลไก refresh ฝั่งหน้าเว็บ และการทดสอบที่เกี่ยวข้อง
ไม่ต้องเพิ่ม migration, ปรับความถี่ polling, เปลี่ยน workflow หรือเผยแพร่ Agent รุ่นใหม่
สำหรับการตรวจหลัง push ให้เทียบ SHA ของ GitHub main กับ deployment ที่ถือ Production alias
ตรวจ `/login` และ `/api/time` ว่าตอบสำเร็จ และยืนยันว่าหน้า Agent ยังส่งผู้ไม่ล็อกอินกลับไปหน้า login
การตรวจ UI หลังล็อกอินอาศัย session ที่ได้รับอนุญาตและตรวจแบบอ่านอย่างเดียว

## Purge / Sync Recovery v1.1.21 rollout gate

เกณฑ์ด้านล่างเป็นขั้นตอนที่ใช้ก่อน Phase 3 อ่านผลและงานที่เหลือใน
[Production closeout](#production-closeout-2026-12-11) ก่อนดำเนินการ เพื่อไม่ apply migration หรือปล่อยรุ่นซ้ำ

รอ owner approval สำหรับ commit/push, Production schema change, deploy, release และ Agent command.
GitHub main เชื่อม auto-deploy จึงต้องยืนยัน schema ก่อนให้ commit ใหม่ขึ้น main.
บน Production ที่ตรวจพบถึง 0014 ให้ตรวจและอนุมัติ Auth commits `76d4789` และ `1f714a8`
ร่วมกับแผน rollout ก่อนใช้ runner ตามลำดับ `0015 → 0016 → 0017`. ห้าม apply 0017 ข้าม journal
หรือนำ Auth ขึ้นโดยไม่ผ่าน owner review. ตรวจ schema หลังแต่ละขั้น, คงผู้ใช้และ settings เดิม,
และตรวจความพร้อมของ email sender/config แยกจาก admin-assisted recovery.

เมื่อ schema ครบและ Central รุ่นใหม่ผ่าน health check ให้ยืนยัน heartbeat ของ Agent v1.1.20
ก่อนเผยแพร่ v1.1.21 ที่มี installer, verified manifest และ component assets ทั้งสี่.
คำสั่ง manual แบบ batch reference คงที่ต้องใช้ v1.1.21; v1.1.20 ยังคุยโพรโทคอล sync เดิมได้
และจะไม่ได้รับคำสั่งใหม่นี้ผ่าน legacy boolean.
เริ่มอัปเดตด้วยคำสั่ง exact Agent scoped และอนุมัติ canary แยก. ตรวจ identity, enrollment,
queue, watermark และ pause state. สำหรับ RPST-05957 ให้ตรวจหลักฐานอีกครั้งก่อนคำสั่ง fresh sync
หรือ purge ซ้ำ. Receipt เดิมที่ยังอยู่เป็นประวัติการรับข้อมูลและไม่ได้ยืนยันว่า facts ยังอยู่.
ไม่มี archive table และไม่ต้องสร้างสำเนา usage facts ใน TiDB. คง Global Sync Policy และ
historical backfill ตามสถานะที่ owner อนุมัติ.

### Production closeout (2026-12-11)

- **Phase 1 — implementation:** เพิ่ม purge fence, durable manual command และ safe supersession ตาม
  [Sync contract](SYNC.md#purge--sync-recovery-v1121) focused baseline 95/95 ผ่าน
- **Phase 2 — local verification:** focused regression 58/58, lint, Central/Agent typecheck และ
  production build ผ่าน Local Central apply 0017 แล้ว การทดสอบ Inno upgrade v1.1.20 → v1.1.21
  บน For-dev ที่แยกเครือข่ายผ่าน ตรวจ Tray, authenticated heartbeat, synthetic purge/manual sync
  (2 → 1 → 2 rows), identity, settings, watermark, recovery files และ Scheduled Tasks
  จากนั้นหยุด Agent และคืน Firewall เดิม
- **Phase 3 — Production:** Auth commits `76d4789` และ `1f714a8` ขึ้นพร้อม sync commit
  [`8a96f5f`](https://github.com/ammedicine/drug-data-center-sankamphaeng/commit/8a96f5ff20d87257a7d2b8bdf132d52c7f6cef98)
  TiDB apply 0015 → 0016 → 0017 ก่อน push และตรวจ schema หลังแต่ละรายการ โดยไม่แก้ hash ประวัติ
  Vercel Production ยืนยัน revision ตรงกัน `/login` และ `/api/time` ตอบ 200 และ
  `/admin/fleet` redirect ผู้ไม่ล็อกอินไปหน้า login เจ้าของยืนยันว่าเว็บใช้งานได้
  ข้อความยืนยันจากเจ้าของครอบคลุมการใช้งานเว็บโดยรวม ส่วนยอดบน Dashboard และ Drug Usage Report
  หลังล็อกอินยังไม่มีหลักฐานตรวจเทียบกับ TiDB แยกรายหน้าในรอบ canary
- **Release:** [v1.1.21](https://github.com/ammedicine/drug-data-center-sankamphaeng/releases/tag/v1.1.21)
  tag ชี้ commit ข้างต้น ดาวน์โหลด installer, manifest และ component ทั้งสี่กลับมาตรวจ SHA-256 ผ่าน 6/6
  ไฟล์ installer มีขนาด 41,567,283 bytes และ SHA-256
  `d33655eb47cd050f14d966355ee226af44b81f2bcf2440cdc3af86c0ce5d3247`
- **For-dev RPST-05957:** manual `2025-10-01` ถึง `2026-12-10` ปิดรอบ `SYNC-20261211-000003`
  เป็น `ABORTED / SUPERSEDED` โดยเก็บ 45 Central receipts เดิมไว้ รอบใหม่ `SYNC-20261211-000004`
  จบ `COMPLETED` และมี completion audit ครั้งเดียว รวม 61 receipts, 30,272 รายการ, reject 0
  ตรวจพบ 30,272 fact keys ไม่ซ้ำ ครอบคลุม 434 วันที่มีข้อมูลในช่วงดังกล่าว Watermark ตรงกันที่
  `2026-12-10` Pending/failed/quarantine เหลือ 0 และล้าง local recovery หลัง reconciliation
  งาน manual จบแล้วโดยไม่มี worker ค้าง ไม่มี production purge เพิ่มในรอบนี้
- **Fleet:** 1 Agent v1.1.21 (For-dev) และ 3 Agents v1.1.20 ที่ส่ง heartbeat หลัง deploy ได้
  For-dev ใช้ Phase 2 build ซึ่งเทียบ bundle แล้วต่างจาก release เฉพาะ build label จึงยังแสดง build ID
  เดิมใน Fleet ให้ตรวจ exact release build และ telemetry ของ Agent ทีละเครื่องก่อนขยาย rollout
  ต้องได้รับอนุมัติจากเจ้าของก่อนส่งคำสั่ง update ให้ Agent อื่น
- **Policy/Auth/Storage:** Production policy ที่อ่านพบ active revision 1 ตั้งแต่ `2025-10-01`
  อยู่แล้ว Phase 3 คง policy เดิมและไม่ได้เริ่ม historical backfill ระบบอีเมลยังไม่พร้อมตาม
  [Auth Recovery](AUTH_RECOVERY.md#production-recovery-policy) ใช้ผู้ดูแลออกรหัสผ่านชั่วคราว
  TiDB จำกัด 5 GB ค่าประมาณข้อมูลพร้อม indexes หลัง canary อยู่ที่ 203.9 MB ตาม
  `information_schema` ซึ่งเป็นค่าประมาณระดับ schema

## 5. Global Sync Start Date rollout (historical baseline and safety gates)

### Historical production snapshot (2026-10-25, superseded for current-state reporting)

- Central deploy architecture Phase B–E แล้ว และ production apply additive migrations 0012 → 0013 → 0014 แล้ว
- desired policy revision มีอยู่ แต่ active revision = `0`, active date ไม่มี และ enforcement ยัง inactive
- ไม่มี historical backfill และไม่มี automatic backfill/automatic fleet resume
- `v1.1.16` เป็น published historical release, `v1.1.17` เป็น local/unpublished Dev build,
  `v1.1.18`/`v1.1.19` เผยแพร่แล้ว และ `v1.1.20` เป็น current published patch release
- rollout Phase 1–3 เสร็จแล้ว: 05957 For-dev ใช้ v1.1.20, legacy recovery batch
  `SYNC-20261021-000001` COMPLETED และ queue/failed/quarantine = 0
- Agent production ที่เหลืออาจยังเป็น v1.1.19 และ fleet ยัง centrally paused ระหว่างรอ controlled rollout Phase 4/4

Central-first schema/deployment และ v1.1.18 durable-recovery canary เป็น milestone ที่เสร็จแล้ว ไม่ใช่
ขั้นตอนที่ยังรอทำ Protocol semantics ยังเหมือนเดิม: forward rollout ไม่ต้องรอ
`idempotentUploadChunk`; historical backfill ต้องมีทั้ง `remoteSyncStartDate` และ
`idempotentUploadChunk` ผ่าน receipt/reconciliation gate และเริ่มได้เฉพาะคำขอ `SUPER_ADMIN`
ทีละ Agent ตาม [GLOBAL_SYNC_BACKFILL.md](GLOBAL_SYNC_BACKFILL.md)

Rollback ห้ามลด revision, ลบข้อมูล หรือแก้ release เดิม: pause fleet, สร้าง revision ใหม่ที่คืนวันก่อนหน้า,
รอ acknowledgement, activate แล้ว resume canary อย่างมีลำดับ Purge ไม่ใช่ขั้นตอน rollback ของ policy

### Controlled rollout Phase 4/4 gate (historical plan and continuing safety requirements)

รายการด้านล่างเก็บเกณฑ์จาก snapshot เดิมไว้ ตรวจ policy และ fleet จริงจาก
[Production closeout](#production-closeout-2026-12-11) ก่อนนำไปใช้ การพบ active policy
ไม่ได้ยืนยันว่าทุกขั้นตอนในแผนเดิมเกิดขึ้นแล้ว

- [ ] ยืนยัน backup/schema/health ปัจจุบัน โดยไม่ apply migration ซ้ำและไม่ใช้ `db:push`
- [ ] คง fleet paused และอัปเดต Agent ทีละเครื่องด้วย exact Agent-scoped `SUPER_ADMIN` command เท่านั้น
- [ ] หลังแต่ละเครื่องตรวจ identity, credential, enrollment, facility, settings, watermark,
  queue/failed/quarantine, recovery state, updater/pause state และ installer/scheduled-task identity เดิม
- [ ] ยืนยัน heartbeat/capability/readiness ของ Agent ปัจจุบันก่อนดำเนินการกับเครื่องถัดไป
- [ ] ห้าม activate policy, resume Agent หรือสร้าง historical backfill โดยอัตโนมัติ
- [ ] การ activate policy และ controlled resume ต้องเป็น milestone แยกที่ owner อนุมัติอย่างชัดเจน

### Controlled Agent updates (v1.1.19+)

- การย้ายจาก legacy updater ของ v1.1.18 เป็น v1.1.19 เป็น historical one-time bootstrap ที่เสร็จแล้ว
- การ publish release ทำให้ scheduled task เห็นรุ่นใหม่เป็น `AVAILABLE` เท่านั้น ไม่ใช่ rollout authorization
- การติดตั้งต้องเริ่มจากคำสั่ง `SUPER_ADMIN` ที่ durable ใน `agent_update_commands` สำหรับ Agent เป้าหมาย
  และ Agent ต้องตรวจ exact Agent ID/version/asset/size/SHA-256 กับ published release ก่อน download/install
- คำสั่งเก่า, terminal, คนละ Agent หรือ metadata ไม่ตรงห้ามนำกลับมาใช้ และการ restart ห้ามขยายสิทธิ์
- paused Agent อัปเดตได้เมื่อมีคำสั่ง exact นี้ โดย pause state, identity, credential, enrollment, settings,
  watermark, recovery manifest และ queue/failed/quarantine ต้องไม่เปลี่ยน ห้ามอาศัย GitHub latest เพื่อ rollout
- ก่อน handoff ต้องผ่าน manifest trust-chain, component integrity, environment/readiness และ exclusive lock;
  v1.1.20 คงกติกานี้ทั้งหมดและแก้เฉพาะ PAUSED GUI startup/control-card crash
