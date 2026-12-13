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

#### v1.1.22 Phase 1.1 rollout-slot reliability (local candidate)

The old MySQL promotion statement counted active commands from the same table
it updated. InnoDB captured two concurrent promotions holding shared locks on
the status index and each waiting for insert-intention locks on that index.
The clean baseline could also pass, depending on transaction timing. Central now
locks one lazily created `system_settings` row before reserving a slot. The
transaction uses a bounded, nonlocking `READ COMMITTED` read of active commands
and a conditional update of the exact `REQUESTED` row. Slot limits, expiry,
scoping, and the signed update payload remain the same. The singleton setting is
the only added database record. Idle and already-delivered heartbeats do not
enter the reservation transaction. No new polling, retry loop, or migration.
The remote-update MySQL suite passed 17/17 in three consecutive isolated runs
and in the wider local suite, including the concurrent first-use gate case.

Before a controlled rollout, confirm that the target TiDB uses pessimistic
transactions and supports `READ COMMITTED`, then exercise concurrent requests
in a disposable target before enabling the rollout. Keep the v1.1.21 compatibility
path and deploy Central before the v1.1.22 canary.

#### v1.1.22 Phase 2 build and controlled UAT (local, NO-GO)

- **Clinical-load gate blocked.** See the [synthetic JHCIS comparison](SYNC.md#v1122-phase-2-clinical-load-gate-local-blocked).
  For-dev is still on v1.1.21. Its installed configuration addresses non-loopback
  Central and JHCIS endpoints, and the Windows shell was unelevated. The installer
  was not launched against that installation. Enrollment, settings, credentials,
  sync/recovery files, firewall and scheduled tasks were left in place.
- **Isolated TiDB gate passed.** TiDB v8.5.8 with PD and TiKV ran on WSL loopback
  in pessimistic mode. Eight simultaneous requests peaked at two slots and used
  one gate row. The `READ COMMITTED` check observed a waiting reservation while
  the gate lock was held. Release, cancellation, expiry and duplicate delivery
  passed for v1.1.21 and v1.1.22 fixtures. The disposable schema was dropped
  and fixture listeners stopped. No migration runner or production DB was used
  for this gate.
- **Local installer integrity passed.** Inno Setup 6.7.3 compiled
  `SDCAgent-Setup-1.1.22.exe` (41,568,320 bytes). The setup and GUI embed v1.1.22.
  The Agent reports `233eee7-dirty` from the uncommitted source snapshot.
  The four payload files unpacked from the installer matched the manifest and
  separate assets by size and SHA-256. The installer was only unpacked and tested
  offline. A publishable build must come from the eventual approved clean commit.
  No existing release was modified.
- Installer SHA-256 `03a06180d8190f9c7c6b2b2e0853c77d75c366c86b765d948ee312f4bb7ca884`.
  Manifest SHA-256 `7ab51bd6c906768de2bd706bc8f6c4b7332085a1006ce82a4479caa1db80ba02`.
- The local suites passed 741/741 and the focused sync, Verify and updater suites
  passed 89/89. Lint, Web and Agent typecheck, production Web build and
  `git diff --check` passed. The live-JHCIS pipeline suite was excluded.
  Actual For-dev upgrade, worker/tray startup, task preservation and interrupted
  installer recovery remain unverified on the installed machine.

#### v1.1.22 Phase 2.1 local optimization (Phase 2.2 NO-GO)

The [Phase 2.1 comparison](SYNC.md#v1122-phase-21-scheduled-read-optimization-local)
measured 81 reads in the optimized fresh scheduled window. Unchanged windows
still materially increased source load relative to v1.1.21. The two-slot
check passed again on isolated TiDB. The previous Phase 2 installer represents
the earlier source snapshot. No installer was built or installed in Phase 2.1.

#### v1.1.22 Phase 2.1.1 local policy (Phase 2.2 NO-GO)

The owner approved eventual consistency for reporting. The
[policy and fixture comparison](SYNC.md#v1122-phase-211-reporting-consistency-policy-local)
record the bounded scheduled window, batch completion checks, explicit Verify,
and clinical-load hold. Phase 2.1.1 did not build or install a release artifact.

#### v1.1.22 Phase 2.2 controlled For-dev upgrade (Phase 3 NO-GO)

- One owner-approved UAC prompt opened the session used for the entire
  upgrade and restoration. For-dev 05957 upgraded from v1.1.21 to v1.1.22
  after Agent-specific outbound isolation was enforced. Setup SHA-256
  `f3e194583cd4769626dc370e05f0bde7fb0e34a150b5852d4f0b03c6df3f0eaf`
  (41,567,486 bytes). The manifest and four extracted components matched
  their separate assets and the installed files.
- The owner data directory was moved out of the installed Agent's view for
  the upgrade and UAT, then restored to its original path. Enrollment,
  credentials, settings, source configuration, watermark, queue, receipts
  and recovery manifests were byte-identical. The installer launched the
  tray and registered both tasks. The installed worker passed heartbeat,
  restart and exact Verify acknowledgement replay with an isolated Local
  Central and synthetic database. No live JHCIS was required for this run.
- The firewall baseline was restored. For-dev is stopped and its two Agent
  scheduled tasks are registered but disabled pending owner review. No
  Production Central connection was made. See the
  [realistic workload evidence](SYNC.md#v1122-phase-22-realistic-workload-check-local)
  before approving a production rollout.

#### v1.1.22 Phase 3 scope

The owner accepted the measured MyISAM contention for the For-dev 05957
canary on DESKTOP-BVH8F8L only. The earlier hold and benchmark evidence
remain part of the rollout record. Register the release against the same
clean commit deployed to Central. Keep v1.1.21 marked Latest during the
canary so legacy latest-release clients continue to see the existing
version. Install or run v1.1.22 on For-dev only and confirm the exact
build, heartbeat, ordinary receipt-backed completion, watermark,
request-specific Verify acknowledgement and queue state before owner review.

The Phase 3 read-only preflight found that For-dev still held a local watermark
of 2026-12-10, but Central had no watermark for this enrollment. The Agent
would adopt the null value at heartbeat. A subsequent scheduled catch-up
would then use the initial collection range, which is outside the accepted
ordinary canary window. Keep For-dev stopped until a bounded starting range
can be established through the supported workflow and approved by the owner.

#### v1.1.22 Production canary preflight, 2026-12-12 (NO-GO)

The earlier null watermark is historical. The read-only Production check
found matching For-dev local and Central watermarks of 2026-12-12. Central
already recorded v1.1.22 build `a327772` for For-dev. The earlier incremental
batch `SYNC-20261212-000040` covered 2026-12-05 through 2026-12-12 and completed
with 207 accepted, zero rejected, and one completed receipt with the same
totals. The sibling Agent remained on v1.1.21 and reported the same watermark.
Both Agents had empty reported queues and no pending manual, Verify, update,
or historical backfill request at the check.

For-dev was stopped locally. Its desired Central state was PAUSED, while its
last effective report was RUNNING. Clinical inactivity and current live-source
identity were not independently verified. The Agent was left stopped and no
fresh canary ran. Production Verify, concurrent clinical-load checks, and the
rollout readiness check remain outstanding. Release v1.1.22 stayed published
without Latest promotion. v1.1.21 remained Latest. The previously measured
MyISAM catch-up contention still applies to rollout decisions.

A follow-up read-only check verified that the configured non-loopback JHCIS
endpoint returned PCUCODE 05957 on MySQL 5.6.45. Its `visit` and `visitdrug`
tables use MyISAM. Over a 16-second observation the database exposed no other
JHCIS sessions and no increase in write counters. Clinical operating hours
still require confirmation before resuming For-dev. At the recheck neither
Agent had sent a recent heartbeat or had an open Central batch. The sibling's
displayed SYNCING value was its last report.

After the owner confirmed the clinical stop window, For-dev sent a fresh
authenticated v1.1.22 heartbeat and started a bounded incremental canary
for 2026-12-05 through 2026-12-12. Batch `SYNC-20261212-000041` extracted
213 rows with durable EOF at sequence 1. Central accepted all 213 rows
with one completed receipt and zero rejections. The batch remained
UPLOADING with no completion timestamp when the observation window ended.
The worker was stopped and Central PAUSED was restored for For-dev only.
The recovery manifest, local receipt, and existing watermark were retained.
No clinical write was detected by the source counter guard during the run.
Production Verify and the completed-batch load measurement did not run.

Promotion remains NO-GO. v1.1.21 is still Latest. Fleet also showed the
offline 05958 enrollment without a verified build or controlled-update
capability. Verify its updater behavior before any Latest promotion that
must preserve exact-Agent authorization and the two-slot limit. Keep 05954
as the next facility candidate after the canary and readiness gates pass.

#### v1.1.22 Production recovery, 2026-12-12 (completed, promotion held)

The owner excluded the newly registered, non-operational 05958 from
rollout acceptance and authorized live JHCIS schema and drug-master reads
outside clinical hours. For-dev resumed the original batch using the
installed v1.1.22 release. Recovery reused the original 213-row receipt
and durable EOF. Central completed the same batch in about 65 seconds
with one completion audit, one unchanged receipt, 213 distinct owned
records, and zero rejections. The watermark remained 2026-12-12.
Pending, failed and quarantine queues were empty. Local recovery metadata
and the receipt were copied to local evidence before the Agent's normal
completion cleanup.

Bounded check-only Verify for 2026-12-05 through 2026-12-12 found 213
eligible JHCIS records against 215 in Central. Central already held 215
records in this window before recovery. The cause of the two-record
surplus remains unverified. For-dev was stopped and Central PAUSED was
restored. No surplus records were removed. v1.1.21 remained Latest
because the Verify gate did not pass. No update command was sent to
another Agent. The two-slot controlled-update limit remains in force.

#### v1.1.22 exact-key closeout, 2026-12-12

The read-only comparison for 05957 from 2026-12-05 through 2026-12-12
found all 213 eligible JHCIS keys in Central, with matching service dates,
no missing keys, and no duplicate keys. The two additional Central keys
both date to 2026-12-11 and were last written by the `ห้องยา pod` Agent
before the v1.1.22 release, in completed batches
`WEB-01m9ht2t0b6ctsepe7rp2mnnhm` and `SYNC-20261211-000430`. Neither key was
written by the For-dev canary. Both source visits remain, but the original
visit-and-drug pairs no longer exist. The available evidence does not
distinguish source deletion from a drug-code edit. Both Central records
are retained under the non-deletion policy. The owner accepted this
expected Verify finding for release closeout. Facility 05958 remains
outside rollout scope.

GitHub now marks v1.1.22 as Latest at the original release tag and commit
`a327772cfb7f4f7a5f49b5e18441c0f6ffb51bdc`. The six published assets were
left intact. Production Fleet displays For-dev as current and v1.1.22
as available for 05954, 05957 ห้องยา pod and 05959. Those three Agents
were offline at closeout. Keep the two-slot limit and exact-Agent update
authorization. Check 05954 first when it returns, including its two
reported failed queue items, before authorizing its update. Facility
05958 remains excluded and received no command.

For-dev on `DESKTOP-BVH8F8L` resumed normal operation with the installed
v1.1.22 worker and tray. Central observed a fresh online heartbeat,
desired and effective RUNNING, watermark 2026-12-12, and empty pending,
failed and quarantine queues. Restoring the local `SDCAgentAutoUpdate`
and `SDCAgentTimeSync` scheduled tasks requires Windows administrator
access. The closeout could not confirm both tasks enabled, and
`SDCAgentAutoUpdate` was still disabled at the last check.

#### v1.1.23 Phase 3 checkpoint (2026-12-13, NO-GO)

- The TiDB Cloud preflight confirmed the migration journal still ended at
  0017. A uniquely named synthetic table accepted the 0018 table DDL with
  TTL enabled and a 15-minute job interval. A scheduled TTL run removed
  the expired 58,708-byte encrypted fixture while retaining the unexpired
  row without any application or manual deletion of the expired row.
  The foreign-key DDL also succeeded on the emptied fixture. The test
  table was dropped and its absence was verified. The real migration was
  held. Previous Local MySQL authorization and redaction evidence was
  reused.
- For-dev was identified and both installed executables were isolated by
  active outbound blocks. The candidate installer reached v1.1.23 and
  registered both Agent tasks. The installer retained the previous Start
  Menu group and created the expected Start Menu and Desktop shortcuts.
  The verification script had assumed the new group name and aborted
  before the installed GUI and Tray visual checks. In a retry, identify
  the shortcut by its exact target and validate its icon in the existing
  group.
- The published v1.1.22 installer was used for rollback. A task security
  descriptor restore returned an argument error, so an additional
  elevated recovery restored the parked ProgramData and installed
  configuration byte-for-byte and verified the original Firewall state.
  For-dev is stopped on v1.1.22 with both Agent tasks disabled. The exact
  original task XML and ACL were not fully reverified.
- No JHCIS access, commit, push, production migration, deployment or
  v1.1.23 publication occurred. v1.1.22 remained Latest. The next gate
  is completion of the isolated Windows check before any release steps.

#### v1.1.23 Production release checkpoint (2026-12-13)

- The owner approved continuing with the existing TiDB Cloud TTL and
  isolated installation evidence. Source commit
  `f344fd4081b4fc146eb5e901bca1af94166e2015` is on `origin/main`.
  Production migration 0018 was applied once. The prior migration
  journal entries and hashes matched exactly before and after. The
  diagnostics table was empty with TTL and its foreign key verified.
- Vercel reported success for that source commit. The production alias
  returned 200 for `/login` and `/api/time`. An anonymous diagnostics
  request returned 401.
- [v1.1.23](https://github.com/ammedicine/drug-data-center-sankamphaeng/releases/tag/v1.1.23)
  was published from the clean commit without changing Latest. All six
  GitHub asset digests matched the build. The published installer and
  manifest were downloaded and hashed again. Installer SHA-256 is
  `f95a2a9a4466d0b4aaf11f1fe21cdac242abfd864f97360d9b8b4ab26f4e60c8`.
- The Production diagnostics feature flag remains pending. The Vercel
  CLI session requires owner authorization and the dashboard displayed
  an account-security prompt. The single UAC request for the published
  installer was canceled before the upgrade script started. For-dev
  remains stopped on v1.1.22 with both scheduled tasks disabled.
  Production Remote Log Viewer delivery, redaction and request cleanup
  are pending. v1.1.22 remains Latest and fleet rollout is on hold.

#### v1.1.23 Production canary follow-up (2026-12-13)

- After the Production release checkpoint, the owner authenticated to
  the owning Vercel scope. We enabled `AGENT_DIAGNOSTICS_ENABLED` in
  Production. One redeploy of the existing source revision
  `f344fd4081b4fc146eb5e901bca1af94166e2015` picked up the setting.
  The Production diagnostics endpoint returned 401 to an anonymous
  request and used private, non-cacheable responses.
- The published installer upgraded only For-dev 05957. The release
  manifest and four installed immutable components matched their
  SHA-256 digests. The Windows GUI, notification-area icon, Desktop and
  Start Menu shortcuts were verified. Enrollment and installed
  configuration were restored after isolated installation. The original
  ProgramData, credentials, settings, watermark and recovery evidence
  were preserved. Windows elevation was needed again to restore
  `SDCAgentAutoUpdate` and `SDCAgentTimeSync` after the first session
  ended during the GUI check. Both tasks were verified enabled with
  their expected executable, arguments, principal and triggers.
- A request from the Production Fleet page as SUPER_ADMIN returned
  11 synthetic log lines from the published Agent. The viewer retained an
  allowed operational message and masked both synthetic sensitive
  markers. The temporary payload was encrypted in Central. The audit
  entry recorded request metadata only. The canary worker used a
  separate data directory with JHCIS unreachable, and its temporary copy
  of the enrollment file was removed after the worker stopped.
- The normal For-dev worker resumed from its original data directory
  on v1.1.23 with a fresh Production heartbeat, zero pending, failed and
  quarantined entries, and no active batch at the handoff check. No
  manual Sync or Verify command was sent.
- The owner authorized promotion while the existing canary TTL check
  was pending. GitHub resolved v1.1.23 as Latest with all six
  published assets intact. Production Fleet showed For-dev online on
  the latest version and offered v1.1.23 to eligible older Agents.
  05954 remained offline. No update command was sent to another
  Agent. The two-slot controlled-update limit and 05958 exclusion
  remain in effect.

#### v1.1.24 release closeout (2026-12-13)

- [Agent v1.1.24](https://github.com/ammedicine/drug-data-center-sankamphaeng/releases/tag/v1.1.24)
  is Latest. The release tag points to
  `763981f60f257d09b423a464493fd2af09c8d3c5`. GitHub returned the same
  six asset IDs, sizes and SHA-256 digests before and after promotion.
  The installer SHA-256 is
  `4acb8e51e35a8aee4a7c3a92f22fedc3b12eb0e10ff0c5d5007eb04007ca965d`
  and the manifest SHA-256 is
  `1acc75f97fd50a0054ad17c80031ee6b785e8e44a01e6d760118c2b0d34d1ce2`.
  Central's `/api/agent/update` returned v1.1.24, the expected installer
  digest and update eligibility. Fleet uses the same server-side release
  lookup. The authenticated Fleet page itself was not opened during closeout.
- For-dev 05957 upgraded in place and all four installed component hashes
  matched the release manifest. Desktop and Start Menu both target the
  installed EXE and use the approved ICO at its content-versioned path,
  with one shortcut per location and the startup shortcut preserved.
  The owner manually accepted the compact GUI, navigation, both icons
  and System Tray behavior.
- The isolated v1.1.24 worker was alive when Central acknowledged its
  heartbeat. It was stopped before its scheduled sync interval, with
  JHCIS directed only to loopback. Enrollment, credentials, settings,
  environment, queues, watermark and recovery files were restored
  byte-for-byte. Both scheduled tasks were verified enabled after upgrade.
  At closeout the installed version was still v1.1.24 and the normal
  worker remained stopped, matching its state before the upgrade.
- The design handoff remains in the local `UI-SDC-Agent-Design/` folder.
  See [Agent usage](AGENT.md#compact-native-ui-and-windows-shortcuts-v1124)
  and [Windows upgrade instructions](../agent/installer/README.md#v1124--compact-gui-and-refreshed-shortcuts).
  No other facility received an update command. Further rollout remains
  subject to authenticated authorization and the existing two-Agent
  concurrency limit.
