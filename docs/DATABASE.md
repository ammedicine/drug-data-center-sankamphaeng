# DATABASE — Central Database (TiDB Cloud)

Schema ทั้งหมดอยู่ในไฟล์เดียว: `src/lib/db/schema.ts`
Migration: `npm run db:generate` → ไฟล์ใน `drizzle/` → `npm run db:migrate`

## ตาราง

| ตาราง | หน้าที่ | คีย์สำคัญ |
|---|---|---|
| `users` | ผู้ใช้ + role + facility ที่ผูก | `users_email_uq` |
| `account_tokens` | token ยืนยันอีเมล/กู้รหัสผ่าน (เก็บ SHA-256, ใช้ครั้งเดียว) | `account_tokens_hash_uq` |
| `facilities` | รพ.สต. | `facilities_code_uq`, `facilities_pcucode_uq` |
| `facility_users` | สิทธิ์เพิ่มเติมข้ามสถานบริการ | PK (facility_id, user_id) |
| `agents` | Agent ของแต่ละสถานบริการ + สถานะ + watermark | `agents_facility_idx` |
| `agent_credentials` | keyId + secret (เข้ารหัส AES-256-GCM) | `agent_credentials_key_uq` |
| `agent_enrollment_tokens` | token ครั้งเดียว มีวันหมดอายุ (เก็บเป็น hash) | `..._hash_uq` |
| `agent_request_nonces` | กัน replay | PK nonce |
| `sync_batches` | ประวัติทุกรอบ sync | `sync_batches_ref_uq (agent_id, batch_ref)` |
| `sync_upload_receipts` | ผลประมวลผล upload chunk แบบ exactly-once | `sync_upload_receipts_identity_uq (agent_id, batch_id, chunk_ref)` |
| `sync_rejects` | เฉพาะแถวที่ถูกปฏิเสธ พร้อมเหตุผล | `sync_rejects_batch_idx` |
| `drugs` | drug master ต่อสถานบริการ | `drugs_facility_code_uq` |
| `drug_usage` | ข้อมูลการจ่ายยา (ตารางใหญ่) | `drug_usage_record_key_uq` |
| `audit_logs` | เหตุการณ์สำคัญ | 3 index ตาม facility/actor/action |
| `system_settings` | ค่าตั้งระบบ | PK setting_key |

ทุกตารางมี `created_at` / `updated_at` (ยกเว้นตารางที่เป็น log ล้วน)

Migration 0015 เพิ่ม `users.email_verified_at` แบบ nullable และ `account_tokens` แบบ additive;
ความหมาย `used_at` และ transaction contract อยู่ใน `docs/AUTH_RECOVERY.md`.

Migration 0016 เพิ่ม `users.must_change_password BOOLEAN NOT NULL DEFAULT FALSE` แบบ additive
เพื่อบังคับผู้ใช้ที่ได้รับรหัสผ่านชั่วคราวจากผู้ดูแลไปตั้งรหัสถาวรก่อนใช้งานส่วนอื่น ผู้ใช้เดิมจึง
ไม่ถูกบังคับย้อนหลัง และการออก/เปลี่ยนรหัสยังหมุน `session_epoch` โดยไม่เก็บ plaintext password.

Migration `0017_purge_sync_recovery` เพิ่ม nullable `agents.manual_sync_batch_ref`
และ `sync_batches.invalidated_reason` เท่านั้น. ไม่มีตาราง archive/staging หรือสำเนา usage facts.
ใช้สถานะ ABORTED สำหรับรอบที่ยังเปิดเมื่อถูก invalidate; เก็บสถานะเดิมของรอบที่จบแล้ว
และอาศัย invalidation marker เพื่อปฏิเสธ replay. Apply migrations ที่ค้างตามลำดับก่อนเปิด
Central build ที่อ่าน 0017 และก่อนติดตั้ง Agent ที่รับคำสั่ง manual แบบใหม่. การลบเป็น transaction
เดียวดังนั้น scope ที่ใหญ่เกิน transaction/time limit ของ TiDB/Vercel จะล้มโดยไม่ commit บางส่วน
และควรแบ่งเป็นช่วงที่ owner ยืนยันเป็นรายคำขอ

### สถานะ schema และพื้นที่ของ Production

ตรวจยืนยันเมื่อ 2026-12-11 ว่า Production journal ถึง `0017_purge_sync_recovery` แล้ว ลำดับ
`0015 → 0016 → 0017` เป็น additive และตรวจ schema หลังแต่ละขั้นโดยไม่เขียนทับ journal หรือ hash เดิม
Local Central ก็มี 0017 แล้ว ให้ตรวจ journal กับ schema ก่อนใช้ repository migration runner
ในการ rollout สภาพแวดล้อมอื่น

TiDB Production จำกัด **5 GB** รวมข้อมูลและ indexes ให้ติดตามค่าประมาณจาก
`information_schema` ควบคู่กับการใช้งานจริงใน TiDB Cloud การกู้ sync ใช้ unique fact key,
batch metadata และ receipts ที่มีอยู่ ห้ามสร้างสำเนา usage facts เพื่อใช้แทน recovery
ดู [ผลตรวจหลัง canary](DEPLOYMENT.md#production-closeout-2026-12-11)

## drug_usage — หัวใจของระบบ

```
record_key    char(64)  UNIQUE  = sha256(facility_id|pcucode|visit_no|drug_code)
facility_id   varchar(30)
drug_code     varchar(24)
drug_name_snapshot varchar(255)   -- ชื่อยา ณ เวลาที่ sync (กันชื่อยาเปลี่ยนย้อนหลัง)
drug_type     varchar(2)
visit_no      bigint               -- reference ของ JHCIS เท่านั้น ไม่ใช่ตัวระบุผู้ป่วย
usage_date    date
quantity      decimal(14,2)        -- มาจาก visitdrug.unit
unit          varchar(15)          -- มาจาก cdrug.unitsell
sync_batch_id / agent_id / source_pcucode / source_version
```

Index ที่ออกแบบให้ตรงกับ query ของรายงาน:

| index | รองรับ query |
|---|---|
| `drug_usage_report_idx (facility_id, usage_date, drug_code)` | รายงานตามช่วงวันที่ / trend |
| `drug_usage_drug_idx (facility_id, drug_code, usage_date)` | หน้ารายละเอียดยา |
| `drug_usage_type_idx (facility_id, drug_type, usage_date)` | filter ตามประเภทยา |
| `drug_usage_batch_idx (sync_batch_id)` | ตรวจสอบรายรอบ sync |
| `drug_usage_agent_idx (agent_id, usage_date)` | monitoring |

`facility_id` เป็นคอลัมน์แรกของทุก index ที่ใช้กับรายงาน — การกรองตามสถานบริการจึงไม่เคย full scan

## ทำไมไม่ใช้ FOREIGN KEY

TiDB เพิ่งรองรับ FK และมีต้นทุนตรวจสอบต่อการ INSERT ... ON DUPLICATE KEY UPDATE
จำนวนมาก ระบบนี้เขียน drug_usage ทีละหลายร้อยแถวต่อ statement และคาดว่าจะโตถึงหลักล้านแถว
จึงเลือกรักษา referential integrity ที่ชั้น service แทน:

- ทุกการเขียน `drug_usage` / `sync_batches` เกิดหลัง `authenticateAgent()` เท่านั้น
  ซึ่ง join `agent_credentials → agents → facilities` มาแล้ว จึงการันตีว่า facility/agent มีจริง
- การเขียนจากหน้าเว็บผ่าน server action ที่ตรวจ `canManageFacility()` ก่อนเสมอ

ถ้าภายหลังต้องการ FK จริง ให้เพิ่มเฉพาะตารางที่เขียนไม่บ่อย (users, agents, facilities)

## เรื่องที่ต้องระวัง

- **อย่าลบข้อมูลการจ่ายยาเก่าเพราะ `drugflag = 2`** — ยาถูกปิดใช้งานภายหลังได้
  แต่ประวัติการจ่ายต้องคงอยู่ (JHCIS_INTEGRATION §15)
- **อย่า aggregate ใน Node** — ใช้ SUM/COUNT/GROUP BY ในฐานข้อมูลเสมอ (`src/lib/services/reports.ts`)
- **`agent_request_nonces` โตเร็ว** — มี cleanup แบบสุ่ม 2% ต่อ request ตัดที่ 2 เท่าของ skew window

## Global Sync Start Date storage (Central foundation, migration 0012)

Phase B ใช้โครงสร้างเดิมโดยไม่สร้าง subsystem คู่ขนาน:

- เก็บนโยบายเดียวใน `system_settings.setting_key = 'global_sync_start_date_policy'`
- JSON value มี schema version, desired date/revision, active date/revision, ผู้แก้และเวลา
  รวมถึง backfill plan แบบ optional
- การไม่มี row นี้คือสถานะ legacy ที่ถูกต้อง ไม่ใช่ migration error และไม่ต้อง seed ค่าเริ่มต้น
- update policy ต้อง lock/compare-and-set ใน transaction การบันทึกวันเดิมไม่เพิ่ม revision
  และ revision ห้ามลดลงแม้เป็น rollback

Migration `0012_global_sync_start_date.sql` เพิ่มเพียง nullable acknowledgement fields
`agents.global_sync_start_date_applied_revision` และ `agents.global_sync_start_date_applied_at`
จึงใช้กับ row เดิมได้โดยไม่ backfill และไม่แก้ Agent identity, facility binding, credential,
enrollment, watermark, pause state หรือ update state เดิม ไม่มี policy row ถูก seed

Migration `0014_global_sync_backfill.sql` เพิ่มเฉพาะตาราง lifecycle ของ historical request และ
nullable queue/quarantine telemetry บน `agents` ค่า `NULL` หมายถึง `UNKNOWN` โครงสร้างนี้ไม่แก้
ความหมายของ `pending_batches`, `failed_count` หรือ `sync_requested_*`; ดู contract และ transition
ทั้งหมดใน [GLOBAL_SYNC_BACKFILL.md](GLOBAL_SYNC_BACKFILL.md)

Migration `0013_sync_upload_receipts.sql` เพิ่มตาราง receipt เท่านั้น โดยเก็บ authenticated Agent,
batch, stable chunk reference, payload SHA-256, status, accepted/rejected counts, stable JSON result
และเวลา created/completed ภายใต้ unique key `(agent_id, batch_id, chunk_ref)` การสร้าง/จบ receipt,
fact upsert, reject และ batch counters อยู่ transaction เดียวกัน จึง retry หลัง timeout ได้โดยไม่เพิ่ม
counter/reject ซ้ำ ตารางนี้ไม่แก้ `drug_usage` key, watermark หรือ Global Sync Start Date schema
และไม่ได้เปิด historical backfill

Production apply additive migrations 0012, 0013 และ 0014 ตามลำดับ การมี schema เหล่านี้ไม่เท่ากับ
การ activate Global Sync Start Date ตอนตรวจรอบเดิม active revision เป็น `0` และไม่มี historical
backfill ให้ใช้ [Production closeout](DEPLOYMENT.md#production-closeout-2026-12-11) สำหรับค่าที่ตรวจล่าสุด
## Temporary Agent diagnostics (v1.1.23 Phase 1)

Migration `0018_agent_diagnostics` adds a Central-only request table with
one row per Agent. It stores the requesting user, line limit, opaque
request ID, expiry and optional AES-256-GCM encrypted sanitized result.
The encryption key is derived from the server-side authentication secret
and bound to the Agent and request. The raw log is never persisted to
Central. Audit records retain request metadata only. No usage, JHCIS,
sync, enrollment or update table is changed by this migration.

Only the original requesting SUPER_ADMIN can retrieve a result, and the
API stops serving expired results immediately after three minutes. The
browser clears its copy at that deadline or on dialog close. TiDB TTL
automatically removes expired encrypted rows in background jobs, which may
run later than the access deadline. Local MySQL ignores the TiDB-specific
TTL clause. The application removes that Agent's expired row when a new
request is issued or when its previous owner looks up the expired request.
Discard the isolated MySQL schema after preview testing.

Leave `AGENT_DIAGNOSTICS_ENABLED` off until migration 0018 is applied and
TTL is confirmed on the intended TiDB deployment. Physical TiDB cleanup
requires a TTL-enabled cluster and was not exercised by the Local MySQL
test. [TiDB TTL documentation](https://docs.pingcap.com/tidb/stable/time-to-live/)

Storage is bounded to one encrypted result per supported Agent plus the
metadata audit for each request. The response ceiling is 256 KiB and the
fixed projection permits at most 500 short entries. The normal heartbeat
adds one indexed request lookup only when the feature is enabled and the
client advertises support. Operators poll only while waiting in the
dialog.

In the isolated Phase 1 preview, a signed heartbeat returned a
500-line synthetic snapshot. Its encrypted row payload occupied
53,184 bytes. The focused Local suite passed 53 tests, including
authorization, redaction, matching requests, duplicate delivery,
expiration and heartbeat compatibility.
