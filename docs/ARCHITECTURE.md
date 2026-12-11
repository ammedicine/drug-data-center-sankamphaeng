# ARCHITECTURE

ระบบรวบรวมข้อมูลปริมาณการจ่ายยาจาก JHCISDB ของ รพ.สต. หลายแห่งที่อยู่คนละวง LAN

## 1. ภาพรวม

```
รพ.สต. A (LAN)            Internet                Vercel / TiDB Cloud
┌────────────────┐                              ┌──────────────────────┐
│ JHCISDB (5.1)  │  read-only                   │  Central API         │
│  MySQL 5.6     │◄──────────┐                  │  (Next.js Route      │
└────────────────┘           │                  │   Handlers)          │
                             │                  │        │             │
┌────────────────┐   HTTPS + HMAC (outbound)    │        ▼             │
│ Local Agent    │──────────────────────────────►  TiDB Cloud (MySQL)  │
│  - inspector   │                              │        │             │
│  - extractor   │                              │        ▼             │
│  - offline คิว │                              │  Central Web (SSR)   │
└────────────────┘                              └──────────────────────┘
รพ.สต. B, C, ... เหมือนกันทุกแห่ง
```

กฎที่ห้ามละเมิด (PROJECT_SPEC §2, §32):

- Browser **ห้าม** ต่อ JHCISDB
- Central Server **ห้าม** ต่อ JHCISDB
- รพ.สต. **ไม่ต้องเปิด inbound port** ใด ๆ — Agent เป็น outbound-only
- Agent เป็น **READ-ONLY** ต่อ JHCISDB (บังคับใน `agent/src/jhcis/connection.ts`)

## 2. องค์ประกอบ

| ส่วน | ที่อยู่ | หน้าที่ |
|---|---|---|
| Central Web | `src/app/(app)/**` | Dashboard, รายงาน, หน้าผู้ดูแล (Server Components) |
| Central API | `src/app/api/agent/**` | รับข้อมูลจาก Agent (ลงลายเซ็น HMAC) |
| Export API | `src/app/api/reports/**` | ส่งออก CSV ตาม scope ของผู้ใช้ |
| Auth/RBAC | `src/lib/auth/**` | session (JWT ใน httpOnly cookie), facility isolation |
| Agent auth | `src/lib/agent-auth/**` | HMAC verify, replay guard, enrollment, การเข้ารหัส secret |
| Business logic | `src/lib/services/**` | sync ingest, รายงาน, monitoring, audit |
| Schema | `src/lib/db/schema.ts` | ตารางกลางทั้งหมด (ไฟล์เดียว) |
| Contract ร่วม | `src/lib/shared/canonical.ts` | ใช้ทั้งฝั่ง server และ Agent (record key, HMAC, types) |
| Local Agent | `agent/src/**` | ต่อ JHCIS, ตรวจ schema, ดึงข้อมูล, คิว, อัปโหลด |

`src/lib/shared/canonical.ts` ถูก import โดย Agent ผ่าน path alias `@shared/*`
ทำให้ **record key และวิธีลงลายเซ็นมีนิยามเดียวทั้งระบบ** ไม่มีการคัดลอกโค้ดซ้ำ

## 3. Data flow ของหนึ่งรอบ sync

```
SchemaInspector  ── ตรวจ schema จริง + pcucode ──► ตรวจว่า pcucode ตรงกับสถานบริการ
       │
UsageExtractor   ── SELECT เฉพาะคอลัมน์ที่ต้องใช้ (visitdrug ⋈ visit ⋈ cdrug)
       │
OfflineQueue     ── เขียน payload + stable chunkRef/hash ลงดิสก์ก่อนส่ง (chunk ละ 500 แถว)
       │
CentralClient    ── POST /sync/start → /sync/upload (n ครั้ง) → /sync/complete
       │              ทุก request ลงลายเซ็น HMAC + nonce + timestamp
Central API      ── verify hash → receipt transaction → upsert record_key + rejects + counters
       │
TiDB             ── drug_usage (unique record_key) + sync_batches + sync_rejects + upload receipts
       │
Web              ── aggregate ในฐานข้อมูล แล้วแสดงผล
```

Normal sync มี durable recovery manifest แยกจาก historical-backfill context และบันทึก `batchRef`,
ช่วงวันที่ และ phase แบบ temp+rename ก่อน `sync/start` request แรก เมื่อ Central รับ chunk แล้ว Agent
เก็บ acknowledged receipt ขนาดเล็กไว้จนกว่า batch จะ complete, reconciliation ผ่าน และ local watermark
ถูกเขียนอย่าง durable จึงล้าง manifest/receipt ได้ การ restart ต้องกลับเข้า batch เดิมเท่านั้นและต้อง
fail closed ถ้า queue, receipt, hash หรือ batch evidence ไม่ตรงกัน

## 4. เหตุผลของการตัดสินใจสำคัญ

- **Agent อ่านผ่าน `visit.visitdate` ไม่ใช่ `visitdrug.dateupdate`** — จาก DB จริงพบว่า
  `dateupdate` สูงสุดอยู่ที่ 2026-01-14 ขณะที่ `visitdate` ถึง 2026-08-08 จึงใช้ไม่ได้
  เป็น change marker (ดู CLAUDE.md §3)
- **Incremental แบบ date window + reprocess 7 วัน** แทนการเชื่อ timestamp — ปลอดภัยเพราะ
  ปลายทาง upsert ด้วย record key จึงส่งซ้ำได้โดยไม่เกิดข้อมูลซ้ำ
- **คิวเป็นไฟล์ JSON ไม่ใช่ SQLite** — Agent ต้องติดตั้งบนเครื่อง Windows ของ รพ.สต.
  ที่คุม runtime ไม่ได้ การพึ่ง native binding คือสาเหตุติดตั้งล้มเหลวอันดับหนึ่ง
- **secret ของ Agent เก็บแบบเข้ารหัส (AES-256-GCM) ไม่ใช่ hash** — ฝั่ง server ต้องใช้ค่า
  จริงเพื่อคำนวณ HMAC การเก็บ hash แล้วใช้ hash เป็นกุญแจเท่ากับไม่ได้ป้องกันอะไรเลย
- **ไม่ใช้ FOREIGN KEY บน TiDB** — รักษา integrity ที่ชั้น service แทน เพราะ FK บน TiDB
  เพิ่งรองรับและมีต้นทุนต่อ bulk upsert หลายล้านแถว (ดู docs/DATABASE.md)

## 5. Global Sync Start Date and controlled historical backfill

Global Sync Start Date เป็นนโยบายเดียวระดับอำเภอที่ Central เป็นเจ้าของและ `SUPER_ADMIN`
เท่านั้นที่เปลี่ยนได้ State machine แยกสองสถานะ:

- **desired date/revision** — ค่าที่ Agent ต้องรับและบันทึกอย่าง durable
- **active date/revision** — ค่าที่ Central ใช้บังคับ ingest หลังผ่าน rollout gate

revision นี้แยกจาก pause `controlRevision` โดยเด็ดขาด การบันทึกวันเดิมไม่สร้าง revision ใหม่
และ rollback ต้องสร้าง revision ที่สูงขึ้น ไม่ลดเลขเดิม

Central เก็บ policy ใน `system_settings` และส่ง desired/active state ผ่าน heartbeat แบบ optional
พร้อมรับ applied revision ที่ผูกกับ Agent identity ซึ่ง authenticate แล้วเท่านั้น Capability นี้เริ่ม
ใน local/unpublished v1.1.17 baseline และอยู่ใน published v1.1.18+ `/admin/fleet` รองรับ
readiness/activation กับ active-floor enforcement แล้ว และ upload chunk receipts ป้องกัน
counter/reject ซ้ำจาก ambiguous retry แล้ว Phase E เพิ่ม
คำขอ backfill ทีละ Agent, narrow pause authorization, nullable queue/quarantine telemetry และ
current-request readiness ตาม contract ใน [GLOBAL_SYNC_BACKFILL.md](GLOBAL_SYNC_BACKFILL.md)

Agent v1.1.18 เพิ่ม normal-sync durable recovery โดยไม่เปลี่ยน historical intent: Central ปิด normal
batch แบบ transactional/idempotent และ exact duplicate `/sync/complete` ไม่มี counter, audit หรือ
watermark side effect ซ้ำ ส่วน payload หรือ authenticated Agent/batch identity ที่ต่างกันต้องถูกปฏิเสธ

หลัง apply migrations 0012–0014 และ deploy Central architecture นี้ snapshot เดิมแสดง desired policy
แต่ active revision เป็น `0`/ไม่มี active date ไม่มี historical backfill และ controlled rollout Phase 4/4
ยังไม่เริ่ม สถานะนี้เป็นประวัติ ดู [Production closeout](DEPLOYMENT.md#production-closeout-2026-12-11)
สำหรับ policy ที่ตรวจจริงและ migrations ถึง 0017

v1.1.21 เพิ่ม Central invalidation fence และ manual supersession สำหรับ normal sync
ตาม [Sync contract](SYNC.md#purge--sync-recovery-v1121) เส้นทางต้นทางยังคงเป็น Agent อ่าน JHCISDB
ด้วยสิทธิ์ SELECT เท่านั้น Central purge มีผลเฉพาะข้อมูลการใช้ยาใน TiDB และ metadata ที่เกี่ยวข้อง

```
SUPER_ADMIN sets desired policy
        │
        ▼
Central heartbeat delivery ──► capable Agent persists/applies ──► acknowledgement
        │                                                        │
        └──────── fleet readiness + explicit approval ◄──────────┘
                                  │
                                  ▼
                         activate Central floor
```

ถ้าไม่มี policy row flow นี้ไม่เริ่ม: Agent เดิมใช้ local/default `syncStartDate`, ซิงก์ตามปกติ
และไม่ต้อง acknowledge การรองรับใช้ capability `remoteSyncStartDate`; `syncStartDate` เดิม
ยังคงความหมายเดิม

การ activate ไม่จำเป็นต้องรอ Agent ออฟไลน์ทุกเครื่อง แต่ override ทำได้เมื่อ fleet มี desired
pause, ไม่มี active Central batch, `SUPER_ADMIN` ยืนยันพร้อมเหตุผล และมี audit เท่านั้น
Agent ที่ยัง pending/unsupported ต้องคง paused จนกว่าจะอัปเกรด รับ policy และรายงาน applied

การเลื่อนวันไม่ลบ Central history และไม่ใช่ purge การเลื่อนไปข้างหน้ารักษา watermark กับแถวเดิม
ส่วนรายการคิวต่ำกว่า floor ไป quarantine การเลื่อนย้อนหลังเพียงเปิดช่วงที่ยอมรับได้; historical
recovery ต้องเป็น `MANUAL_RANGE` + reconciliation แบบ explicit และต้องมีทั้ง
`remoteSyncStartDate` กับ `idempotentUploadChunk`

การ activate policy ไม่เริ่ม backfill เอง ทุกครั้งต้องมีคำขอ `SUPER_ADMIN` ที่ผูกกับ Agent,
policy revision, ช่วงวันที่ และ batch อย่างชัดเจน และ historical intent ไม่เลื่อน watermark
