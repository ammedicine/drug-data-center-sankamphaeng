# SYNC — Pipeline, Idempotency, Offline Queue

## 1. ลำดับการทำงาน

```
Extract → Validate → Normalize → Batch → Upload → Verify → Commit
```

| ขั้น | ที่ไหน | ไฟล์ |
|---|---|---|
| Extract | Agent | `agent/src/jhcis/extractor.ts` |
| Normalize | Agent | แปลงเป็น `DrugUsageRecord` (canonical) |
| Batch/Queue | Agent | `agent/src/queue/queue.ts` (เขียนดิสก์ก่อนส่งเสมอ) |
| Upload | Agent → API | `agent/src/central/client.ts` |
| Validate | Central | `src/lib/services/sync.ts` → `validate()` |
| Commit | Central | upsert `drug_usage` + ปิด batch |

## 2. Sync modes

| mode | ช่วงวันที่ |
|---|---|
| `INITIAL` | ตั้งแต่ `MIN(visitdate)` ถึง `MAX(visitdate)` |
| `INCREMENTAL` | `watermark - reprocessDays` ถึง `MAX(visitdate)` |
| `MANUAL_RANGE` | ตามที่ผู้ใช้ระบุ `--from/--to` |
| `RETRY` | ถ้ามี normal batch ค้าง ให้กู้ batch เดิม ส่ง queue ต่อ แล้ว complete/reconcile/watermark; ถ้าไม่มีจึงใช้ legacy queue flush (`sdc-agent retry`) |

**ทำไมต้อง `reprocessDays` (ค่าเริ่มต้น 7):** JHCIS V5.1 ไม่มี change marker ที่เชื่อถือได้
(`visitdrug.dateupdate` ล้าหลัง `visit.visitdate` จริงหลายเดือนใน DB ตัวอย่าง)
จึงย้อนอ่านซ้ำ 7 วันทุกครั้งเพื่อจับรายการที่คีย์ย้อนหลัง — ทำได้เพราะการส่งซ้ำไม่สร้างข้อมูลซ้ำ

## 2.1 Sync Now (สั่งซิงก์เดี๋ยวนี้)

ผู้ที่มีสิทธิ์ (SUPER_ADMIN / FACILITY_ADMIN ของสถานบริการนั้น) กดปุ่มบนเว็บ →
ระบบตั้ง `agents.sync_requested_at` → Agent เห็น `syncRequested: true` ใน heartbeat รอบถัดไป
แล้วเริ่มซิงก์ทันที **ถ้า agent ออนไลน์ ปกติเห็นภายใน 30 วินาที**

ออกแบบเช่นนี้เพราะ Central **ไม่สามารถ** เรียกเข้า LAN ของ รพ.สต. ได้ตาม architecture
(ไม่มี inbound port) การสั่งงานจึงต้องเป็นแบบ pull เท่านั้น
เครื่องที่หลับ ปิด หรือเน็ตหลุด **ไม่มีการรับประกันเวลา** — คำสั่งค้างรออยู่จนกว่า agent จะกลับมา

### จังหวะเวลาของสถานะ (ค่ากลางอยู่ที่ `src/lib/shared/agent-status.ts` ที่เดียว)

| ค่า | ปัจจุบัน | ใช้ทำอะไร |
|---|---|---|
| `HEARTBEAT_INTERVAL_SECONDS` | 30 วินาที | agent รายงานตัวถี่แค่ไหน |
| `STALE_AFTER_SECONDS` | 90 วินาที | เว็บถือว่าออฟไลน์เมื่อไม่มี heartbeat นานเท่านี้ (พลาดได้ 3 ครั้ง) |
| `LIVE_POLL_SECONDS` | 5 วินาที | หน้าเว็บที่เปิดอยู่ถาม `/api/sync/live` ถี่แค่ไหน |
| `LIVE_POLL_HIDDEN_SECONDS` | 30 วินาที | แท็บที่ถูกซ่อนไว้ (กลับมาดูเมื่อไรถามทันที) |

**ห้ามเขียนตัวเลขพวกนี้ซ้ำที่อื่น** ฝั่ง Python มีสำเนาเดียวที่ `gui/theme.py` เพราะ import
TypeScript ไม่ได้ — `gui/smoke_test.py` ตรวจให้ว่ายังตรงกับไฟล์ต้นทาง

### ลำดับและการแสดงสถานะ Agent บนเว็บ

- รายการใน `/admin/agents` และ `/sync` เรียงตามรหัสสถานบริการ ชื่อ Agent แล้วจึง Agent ID
  ฝั่งแสดงผล เพื่อให้ตำแหน่งแถวคงที่เมื่อ heartbeat เปลี่ยน การเรียงของ query กลางยังคงเดิม
- `/sync` ใช้ polling เดิมและเทียบ snapshot โดยไม่นับความต่างที่เกิดจากลำดับ array เพียงอย่างเดียว
  ชะลอการ refresh หน้าเมื่อกำลังเลื่อน แก้ฟอร์ม ส่งคำสั่ง หรือเปิด dialog/popover แล้วนำสถานะล่าสุด
  มาแสดงหลังจบการใช้งาน เพื่อรักษา focus, ตำแหน่งเลื่อน และช่วงวันที่ที่เลือก
  `/admin/agents` ยังรับข้อมูลจากการโหลดหน้าและการทำ action ตามเดิม
- `/admin/agents` แสดงสถานะบนจอเล็กและวางคำสั่งรองในเมนู โดยยังมี Sync Now ในแถว
  `/sync` แสดงสถานะ Agent, การเชื่อมต่อ JHCIS และคิวในช่องชื่อ Agent บนจอเล็ก
  เปิดรายละเอียดเพื่ออ่านชื่อสถานบริการและข้อความผิดพลาดเต็มตามสิทธิ์เดิม เลือกช่วงวันที่ใน dialog
  ที่แบ่งเป็นสองช่องขนาดเท่ากันบนจอกว้างและเรียงลงเป็นคอลัมน์เดียวบนมือถือ
  ส่วน monitoring, ประวัติ, installer และ enrollment ยังอยู่ในหน้าเดิม โดย installer สูงตามเนื้อหา

## 2.2 ความครบถ้วน: ยึด visitdrug เป็นตัวตั้ง

ลำดับจริงใน JHCIS: เปิดคิว -> `visit` (visitno + visitdate) -> คียา -> `visitdrug`

`visitdrug` คือแหล่งข้อมูลจริงของการจ่ายยา ส่วน `visit` ให้แค่วันที่ ดังนั้น:

- ใช้ **LEFT JOIN visit** ไม่ใช่ INNER JOIN (บน DB จริงพบ 18 แถวที่ visit ถูกลบไปแล้ว
  ซึ่ง INNER JOIN จะทำให้หายเงียบ ๆ)
- แถวที่ไม่มี visit -> วันที่ใช้ `DATE(visitdrug.dateupdate)` และตั้งธง `visit_missing = 1`
- `agent doctor` รายงานจำนวนแถวทั้งหมด/แถวที่ไม่มี visit ทุกครั้ง ไม่ปล่อยให้เงียบ

### การไล่ข้อมูล (paging)

`visitdrug` เก็บแบบไม่เรียงลำดับ จึงต้องมีคีย์เรียงที่ unique:
`(visitdate, visitno, drugcode)` ตรงกับ PK `(pcucode, visitno, drugcode)` -> ไม่ข้าม ไม่ซ้ำ

Agent ไล่ `visit` ผ่าน index `vs_date` ครั้งละ 400 รายการแบบ keyset แล้วดึง `visitdrug`
ของ visitno ชุดนั้นผ่าน PK — ไม่ใช้ `LIMIT/OFFSET` เพราะ offset ลึกทำให้การ sync ทั้งฐานช้ามาก

## 2.3 ตรวจนับก่อนและหลังทุกครั้ง

```
นับที่ JHCIS (records_read)  ->  ซิงก์  ->  นับที่ศูนย์กลาง (audit)
                                              |
                                    ต่างกัน? -> ซิงก์ซ้ำเฉพาะเดือนที่ขาด -> นับใหม่
                                              |
                              ยังต่าง -> batch = FAILED + ไม่เลื่อน watermark
```

- ส่วนต่างที่เท่ากับจำนวนแถวที่ถูกปฏิเสธ (มีเหตุผลบันทึกใน `sync_rejects`) ไม่ถือว่าข้อมูลหาย
- รอบซ่อมจะไม่ตรวจซ้ำอีก (`reconcile: false`) จึงไม่มีการวนไม่รู้จบ
- ผลการตรวจแสดงใน CLI, ในโปรแกรมหน้าจอ และเก็บใน `sync_batches.error_message`

## 3. Idempotency

```
record_key = sha256(facility_id | pcucode | visit_no | drug_code)
```

ตรงกับ primary key จริงของ `visitdrug (pcucode, visitno, drugcode)` บวก facility กลาง
ฝั่ง Central ใช้ `INSERT ... ON DUPLICATE KEY UPDATE` บน unique index ของ `record_key`

ผลลัพธ์: retry / timeout / restart / manual sync ซ้ำ → ข้อมูลไม่ซ้ำ ค่าล่าสุดชนะ
ไม่พึ่ง UUID สุ่มเป็นตัวกันซ้ำ (JHCIS_INTEGRATION §13)

ระดับ batch: `sync/start` ด้วย `batchRef` เดิมจะคืน batch เดิม (`resumed: true`) ไม่สร้างซ้ำ

ระดับ completion: Agent persist phase `COMPLETING` ก่อนเรียก `sync/complete`; exact duplicate ของ batch
ที่ complete แล้วคืนผลเดิมโดยไม่มี counter/audit/watermark side effect ซ้ำ ส่วน identity หรือ completion
payload ที่ต่างกัน fail closed การปิด batch และอัปเดต Agent เป็น transaction เดียว จึงกู้กรณี Central
commit สำเร็จแต่ response สูญหายได้

ระดับ chunk: Agent ที่มี `idempotentUploadChunk` บันทึก `chunkRef` และ semantic payload SHA-256
ลง queue แบบ temp+rename ก่อน request แรกและใช้ค่าเดิมหลัง retry/restart Central ตรวจ hash เองและใช้
receipt unique `(agent_id, batch_id, chunk_ref)` ถ้า receipt สำเร็จแล้วจะคืน stable result เดิมโดยไม่
upsert/นับ/reject ซ้ำ; ref เดิมแต่ payload ต่างกันเป็น protocol conflict ส่วน fact, reject, counter
และ receipt result commit ใน transaction เดียวกัน Agent รุ่นเก่าที่ไม่มี identity ยังใช้ legacy path เดิม

## 4. Offline queue

```
agent/data/queue/pending/<batchRef>__000001.json   รอส่ง
agent/data/queue/failed/<batchRef>__000001.json    ล้มเหลวถาวร (4xx)
agent/data/queue/receipts/<batchRef>__000001.json  หลักฐาน chunk ที่ Central รับแล้ว
agent/data/queue/normal-sync-recovery.json         identity/phase ของ normal batch ที่ยังไม่ปิด
```

- เขียนแบบ temp แล้ว rename → ไฟล์ที่อ่านได้คือไฟล์ที่สมบูรณ์เสมอ
- เน็ตหลุด → `flushQueue()` หยุดทันที เก็บของไว้ รอบถัดไปส่งต่อจากเดิม
- 4xx (ยกเว้น 408/429) → ย้ายเข้า `failed/` เพราะส่งกี่ครั้งก็ไม่ผ่าน
- `sdc-agent retry` ย้าย `failed/` กลับเข้า `pending/` แล้วลองใหม่
- manifest และ acknowledged receipts เขียนแบบ temp+rename; manifest ต้องมีอยู่ก่อน `sync/start`
- receipt เก็บ `chunkRef`/payload hash หลัง upload สำเร็จ เพื่อให้ restart กลาง extraction re-read ได้โดย
  ไม่สร้าง identity ใหม่หรือส่ง counter ซ้ำ และล้างได้หลัง Central completion + reconciliation + durable
  local watermark เท่านั้น
- การรับ queue รุ่นเก่าต้องพิสูจน์ batch เดียว, exact range และ expected = accepted + rejected + pending;
  ถ้าหลักฐานไม่ตรงต้องหยุด ไม่เดา batch/identity ใหม่
- normal recovery ไม่ใช้ historical pause exception และ historical backfill ไม่ใช้ normal manifest

### Purge / Sync Recovery v1.1.21

เริ่มจาก Phase 1 และผ่าน Local/Production canary ตาม
[Production closeout](DEPLOYMENT.md#production-closeout-2026-12-11)
สัญญา API แบบ manual batch reference ใน [API](API.md) ต้องใช้ Central ที่ apply 0017 และ Agent v1.1.21
Agent v1.1.20 ยังส่ง normal sync ผ่านโพรโทคอลเดิมได้

- Web purge ต้องเป็น SUPER_ADMIN และยืนยันรหัสสถานบริการ การลบ `drug_usage` ทำจริงใน TiDB
  เฉพาะ facility และช่วงวันที่รับบริการ (inclusive) โดยไม่มีสำเนาหรือ staging ของข้อมูลการจ่ายยา.
  Transaction เดียวกันปิดสิทธิ์ batch เดิมที่ช่วงทับกัน (รวม batch ที่ไม่ทราบขอบเขต),
  ปิด batch ที่ยังเปิดด้วย ABORTED, ถอย watermark ของ Agents ใน facility ตามช่วง และเขียน audit.
  Batch ที่จบแล้วคง status/counters ทางประวัติศาสตร์ไว้ และรับ `invalidated_reason`. Receipts,
  rejects, drug master, credentials, enrollment และ audit เดิมคงอยู่. Purge ถูกปฏิเสธหากมี
  historical request ที่ยังเปิดใน facility. คำขอ purge เดิมใช้ ID เดิมและจะไม่ลบซ้ำหลังมีข้อมูลใหม่
- Start, upload (ทั้งแบบมีและไม่มี receipt) และ complete ของ batch ที่ถูกปิดสิทธิ์ถูกปฏิเสธ.
  Cached receipt เดิมไม่ใส่ข้อมูลกลับหลัง purge และไม่ถูกใช้ตอบว่าสำเร็จสำหรับ batch นั้น.
  ล้างช่วงเดิมซ้ำด้วยคำขอใหม่ได้แม้ rows เป็นศูนย์ เพื่อปิดสิทธิ์ batch ที่ยังค้างจากการล้างแบบเดิม.
  การซิงก์ใหม่ที่ได้รับอนุญาตยังอ่านและส่งข้อมูลใหม่จากต้นทางได้ตาม policy/pause เดิม
- Web manual sync ส่ง batch reference แบบคงที่ผ่าน heartbeat และไม่หมดอายุเพียงเพราะ Agent
  offline. คำสั่งเดิมที่ยังค้างและมีช่วงเดิมใช้ reference เดิม. คำสั่งจะถูกเคลียร์เมื่อ batch ที่ตรงกัน
  complete หรือถูก purge invalidate. Tray “ซิงก์เดี๋ยวนี้” ใช้ช่วง incremental ที่คำนวณตามปกติ
  สำหรับไม่มีวันระบุ; CLI สามารถระบุทั้ง `--from` และ `--to` เพื่อซิงก์ช่วงที่ต้องการโดยตรง
- เมื่อ explicit manual ต้องเริ่มรอบใหม่ Agent แยก manifest เก่าไว้ใน
  `queue/deferred-normal-recovery/` และส่งเฉพาะคิวของ batch ที่กำลังทำ. จะขอ supersede งานเก่า
  แม้ช่วงใหม่แคบกว่าหรือไม่ทับช่วงเดิม. Central ตรวจ Agent, facility และ historical context
  ก่อนปิดสิทธิ์รอบเดิม. Agent ล้าง manifest/queue/receipts เก่าเฉพาะเมื่อช่วงใหม่ครอบคลุมช่วงเดิม
  ทั้งหมด, Central complete สำเร็จ, reconciliation ผ่าน และ local watermark บันทึกแล้ว.
  งานที่ยังไม่ครอบคลุมจะพักไว้และไม่ถูกเลือกโดย scheduled sync หรือ Retry.
  หากต้องการล้างงานที่พักไว้ ให้สั่ง manual ที่ครอบคลุมช่วงเดิมและรอ verified completion.
  ไฟล์คลุมเครือ, quarantine และ historical context จะถูกเก็บไว้
- แยก Central receipts ซึ่งเป็นประวัติการรับออกจาก local receipts ที่ Agent ใช้กู้คิว
  ปิดสิทธิ์รอบเก่าก่อนคืนผล cached receipt หรือรับ completion จึงไม่ทำให้ stale payload กลับมา
  เมื่อช่วงใหม่ไม่ครอบคลุม ให้คง deferred artifacts ไว้สำหรับการตรวจ ไม่ใช้การลบไฟล์หรือ reset
  watermark เป็นวิธีข้ามข้อผิดพลาด

### 4.1 ผู้ผลิต/ผู้บริโภค + คิวมีขอบเขต (2026-09-06)

เดิมเป็นสองขั้นเรียงกัน: อ่าน JHCIS จนครบ **แล้วค่อย** เริ่มส่ง แปลว่าไม่มีอะไรถึงศูนย์กลาง
เลยจนกว่าจะอ่านจบ และคิวโตได้ไม่จำกัด ตอนนี้ตัวอ่านกับตัวส่งทำงานพร้อมกัน

- **upload concurrency = 1 ต่อ agent** ไม่ยิงขนาน เพราะ 20 สถานบริการยิงพร้อมกันอยู่แล้ว
  การเพิ่มความขนานต่อเครื่องคือการย้ายคอขวดไปไว้ที่ TiDB
- **backpressure**: คิวบนดิสก์เกิน `MAX_PENDING_CHUNKS` (12) ตัวอ่านหยุดรอจนเหลือ
  `RESUME_PENDING_CHUNKS` (6) → หน่วยความจำและดิสก์มีเพดาน ไม่โตตามขนาดช่วงข้อมูล
- ถ้าตัวส่งส่งอะไรไม่ได้เลย (ศูนย์กลางล่ม) จะ **ไม่รอค้าง** — ตัวอ่านทำต่อจนจบแล้วเก็บลงคิว
  ข้อมูลอยู่บนดิสก์ครบ รอบถัดไปส่งต่อ (ทดสอบด้วย `bench.mts --outage`)
- durability ไม่เปลี่ยน: ยัง temp+rename, ยัง record_key เดิม และเพิ่ม durable chunk identity ก่อนส่ง

### 4.2 กระจายเวลาซิงก์ (`agent/src/schedule.ts`)

ทุกเครื่องตั้ง "ทุก 1 ชั่วโมง" เหมือนกัน = ตื่นพร้อมกันทุกต้นชั่วโมง

- offset มาจาก `sha256(agentId)` → **เครื่องเดิมได้ช่องเดิมเสมอ** (คาดเดาได้ ตรวจสอบได้)
- แบบ interval กระจายใน 5 นาที แต่ **ไม่เกินความยาว interval เอง**
- แบบเวลาที่ตั้งไว้ (เช่น 08:00) ขยับได้แค่ **ภายในนาทีเดียวกัน** (≤45 วินาที)
  เวลาที่เจ้าหน้าที่ตั้งคือเวลาที่ตั้งใจ ห้ามเลื่อนไป 08:04
- **"ซิงก์เดี๋ยวนี้" ไม่หน่วงเลย** คนกดรออยู่หน้าจอ ไม่ใช่ส่วนหนึ่งของฝูง
- `nextSyncAt` ใน `status.json` คือเวลาที่จะรันจริง (รวม offset แล้ว) ไม่ใช่เวลาตามตารางเปล่า

## 5. Validation (ฝั่ง Central)

แถวจะถูก reject รายแถว (ไม่ล้มทั้ง batch) เมื่อ:
`drug_code` ว่าง · `visit_no` ไม่ใช่จำนวนเต็มบวก · `usage_date` ผิดรูปแบบ/เป็นอนาคต ·
`quantity` ไม่ใช่ตัวเลข หรือ < 0 หรือ > 1,000,000

เหตุผลถูกเก็บใน `sync_rejects` และนับใน `sync_batches.records_rejected`
ทั้ง batch จะล้มก็ต่อเมื่อ pcucode ไม่ตรงกับสถานบริการ (กันข้อมูลข้ามสถานบริการ)

Legacy batch ที่ค้างและไม่มี completion evidence ห้ามปิดเป็น `COMPLETED` หรือเดาสถานะขึ้นใหม่
การปิดทางบริหารที่ได้รับอนุมัติต้องเป็น `ABORTED` โดย `SUPER_ADMIN` ผ่าน conditional transaction
พร้อม USER audit เท่านั้น และต้องไม่แก้ counters, Agent state, watermark, `drug_usage` หรือ batch รุ่นใหม่กว่า

## 6. Retry / backoff

`withRetry()` — exponential backoff + jitter, 5 ครั้ง, เริ่ม 2 วินาที
หยุดทันทีเมื่อเป็น 4xx ถาวร; ยืดต่อเมื่อเป็นปัญหาเครือข่าย

**429 / 503 ที่มี `Retry-After`** — ศูนย์กลางบอกเวลาที่ควรกลับมา agent ต้องเชื่อ
ไม่ใช่ backoff ของตัวเอง (`parseRetryAfter()` รับทั้งวินาทีและ HTTP-date จำกัดที่ 300 วินาที)
ถ้าทุกเครื่องคำนวณ backoff เอง จะกลับมาพร้อมกันอีกรอบซึ่งคือปัญหาเดิม

## 7. ขนาด chunk (วัดจริง 2026-09-06)

| ค่า | ที่ไหน | เหตุผล |
|---|---|---|
| `UPLOAD_CHUNK_SIZE = 500` | `src/lib/services/sync.ts` | ขนาด request ที่ agent ส่ง |
| `UPSERT_CHUNK = 500` | เดียวกัน | 1 chunk = 1 statement (เดิม 200) |
| `MAX_PENDING_CHUNKS = 12` | `agent/src/sync.ts` | เพดานคิว ≈ 6,000 แถวบนดิสก์ |

วัดกับ TiDB Cloud จริง (4,650 แถว, 10 request): `UPSERT_CHUNK` 500 = **~565 ms/request**
เทียบกับ 200 = **~663 ms** ส่วนต่างคือจำนวน round trip ไม่ใช่ปริมาณงาน
500 แถวของ `drug_usage` ≈ 150KB อยู่ในขอบเขต packet/transaction ของ TiDB สบาย ๆ

> **ระวังตอนวัดใหม่:** request แรกหลังเปิด server ช้ากว่าปกติหลายเท่า (เคยวัดได้ p95 19.7 วินาที
> แล้วเข้าใจผิดว่า TiDB เป็นคอขวด) ต้องรันซ้ำอย่างน้อย 3 รอบแล้วทิ้งรอบแรก
> เครื่องมือคือ `agent/measure-central.mts` (ยิงเข้า Central จริง) กับ `agent/bench.mts` (mock Central)

## 8. Global Sync Start Date semantics and controlled backfill

Global Sync Start Date เป็น extraction floor เดียวของทั้งอำเภอ ควบคุมโดย `SUPER_ADMIN` ผ่าน
Central โดยแยก desired state ออกจาก active enforcement และใช้ revision ที่ไม่เกี่ยวกับ pause
`controlRevision`

### Legacy state

ถ้า Central ยังไม่มี global policy row Agent ใช้ local/default `syncStartDate` เดิม ซิงก์ตามปกติ
และไม่ต้องส่ง remote acknowledgement Managed lifecycle เริ่มเมื่อ Central สร้าง desired policy เท่านั้น

### เลื่อนไปข้างหน้า

- เพิ่ม extraction floor แต่ไม่ reset watermark และไม่ลบแถวเก่าใน Central
- Agent ที่ paused และรับ policy แล้วต้องเก็บ pending chunk ที่ต่ำกว่า floor ไว้ใน quarantine
  ห้ามลบหรือย้ายไป failed เพียงเพราะ policy เปลี่ยน
- Central บังคับเฉพาะ active floor และปฏิเสธทั้ง chunk ต่ำกว่า floor ด้วย HTTP `503`,
  `GLOBAL_SYNC_START_DATE_ENFORCED`, `Retry-After: 45`
- forward operation ต้องมี `remoteSyncStartDate` แต่ไม่ต้องรอ `idempotentUploadChunk`

### เลื่อนย้อนหลังและ historical backfill

- การลด floor ไม่เลื่อน watermark ย้อนหลังและไม่เริ่มอ่าน JHCIS อัตโนมัติ
- กู้ย้อนหลังด้วย `MANUAL_RANGE` ที่ระบุช่วงชัดเจน ตามด้วย reconciliation
- เปิด backfill ได้เมื่อ Agent applied policy แล้วและมีทั้ง `remoteSyncStartDate` กับ
  `idempotentUploadChunk`
- ห้าม rehydrate quarantine อัตโนมัติ; successful reread อาจ mark ว่า covered ได้แต่ต้องเก็บ
  quarantine ไว้ตามนโยบาย retention ที่ได้รับอนุมัติ
- Phase E อนุญาตทีละ Agent ผ่าน durable request ที่ผูก exact policy revision/range/batch เท่านั้น
  และ mark coverage หลัง Central ยืนยัน completion + reconciliation gap zero แล้ว
- readiness ใช้หลักฐานของ current request เท่านั้น; telemetry ที่ขาดหรือเก่าเป็น `UNKNOWN`

รายละเอียด lifecycle, retry, pause exception และ coverage อยู่ใน
[GLOBAL_SYNC_BACKFILL.md](GLOBAL_SYNC_BACKFILL.md)

### Idempotency สองระดับ

`record_key` ป้องกัน `drug_usage` ซ้ำ ส่วน `sync_upload_receipts` ป้องกันการประมวลผล chunk,
batch counters และ reject ซ้ำเมื่อ response สูญหาย สองระดับนี้มีหน้าที่ต่างกัน Stable receipt เป็น
prerequisite เฉพาะ historical backfill ไม่ใช่ prerequisite ของ desired policy, acknowledgement,
forward move หรือ active-floor enforcement

Purge เป็น destructive workflow แยกจากนโยบายนี้เสมอ การเปลี่ยนวันห้ามเรียก purge โดยอัตโนมัติ
