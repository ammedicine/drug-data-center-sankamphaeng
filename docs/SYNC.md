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

### Normal sync extraction evidence v1.1.22 (Phase 1, local)

- RPST-05954 had two batches with `recordsRead` 43,588 and 43,603, and acknowledged
  totals 43,589 and 43,604 respectively. In v1.1.21, `countUsage()` and the
  paged stream used separate reads, and the recovery store rejected the larger
  actual count. A subsequent attempt stopped at acknowledged chunk 88. The
  historical cause of the source-count difference remains unverified.
- `recordsRead` remains the estimate sent to `sync/start` and echoed at completion.
  The actual row count, final sequence and ordered chunk-hash digest are persisted
  together by atomic rename after the stream ends normally. Pause and extraction
  errors do not produce evidence of EOF. Receipt totals and old manifest phases
  alone do not establish EOF. A legacy batch can re-read and match the old hashes,
  or stop with its evidence intact if the result can no longer be reconstructed.
- Normal reconciliation uses the durable ledger for the exact batch. Central
  checks contiguous receipts, accepted/rejected counters and the facts owned by
  that Agent's batch before completing for v1.1.22. Existing rows from other
  batches are outside the check. Documented rejects remain separately accounted
  for, and surplus facts are retained. Overlapping late writes by a second Agent
  in the same facility can conservatively block completion if ownership moved.
- For normal sync, the previous count-based monthly skip and repair described
  above are superseded. Scheduled runs still use their existing schedule and
  bounded requested window, but read that window rather than treating equal
  monthly totals as coverage. Compare load and traffic in a single-Agent canary.
  The proof covers the rows emitted by the paged read. Concurrent source edits
  can still change what the reader sees between pages since there is no single
  point-in-time JHCIS snapshot.
  Historical backfill and the explicit monthly Verify workflow remain separate.
- An identical healthy manual request keeps its existing reference. An operator
  can replace a terminal failed/aborted request or an open request with a matching
  batch-specific recovery failure. The existing supersession and deferred-queue
  safeguards still apply. Before Phase 1.1 an ordinary sync could mask a Verify
  through `lastSyncAt`. The Phase 1.1 candidate uses the approved
  [request-specific Verify heartbeat](API.md#post-apiagentheartbeat). Manual sync
  takes priority and leaves Verify pending. Pause, failed or unresolved Verify,
  and disconnection leave the request pending. Legacy Agents retain the old
  boolean behavior until they upgrade.
- For RPST-05954, first retain the manifest, queue and receipts, and inspect only
  metadata and the exact failed sequence. If a complete, matching extraction
  cannot be proved, request owner approval for an exact-range fresh manual batch
  after the matching Central rollout and Agent canary. Never synthesize an EOF
  marker or force-complete the old batch on the strength of its receipt total.
- Phase 1 local synthetic regressions exercise both RPST-05954 count pairs, smaller and
  empty extracts, source changes between count and read, pause during extraction
  and upload, interrupted EOF persistence, completion reply loss, stale manual
  supersession, and batch-scoped reconciliation against a facility surplus. The
  three focused suites passed 41/41, including the disposable Central MySQL
  fixture. The broader run passed 732/734, with two failures in the remote-update
  concurrency suite following a MySQL deadlock. The same deadlock recurred on
  an isolated rerun of that suite. Two runs from a clean baseline snapshot
  passed 17/17 before Phase 1.1 identified and fixed the lock contention.
  Web lint, Web and Agent typechecks, and the production Web build
  passed. The live-JHCIS pipeline suite was excluded.
- Phase 1.1 local regression passed 741/741, and the focused rerun passed 65/65,
  with the disposable Central MySQL fixture enabled. The Verify cases include
  legacy heartbeat payloads, offline delivery, a sync timestamp changing while
  Verify is pending, same-second duplicate requests, pause, unresolved results,
  worker restart and stale acknowledgements. The live-JHCIS pipeline suite was
  excluded again.

### v1.1.22 Phase 2 clinical-load gate (local, blocked)

The JHCIS SQL audit covered schema inspection, date bounds, counting, extraction,
drug master, monthly audit/Verify and recovery. Source queries use read-only
statements. The existing exact `SET NAMES utf8` changes session encoding only.
The candidate adds no source locking reads, explicit table locks, snapshots,
transactions, writes or schema changes. New locks belong to Central. The source
pool uses two connections, 10-second connection, 20-second acquire and
120-second statement timeouts, and 400-visit keyset pages. The orphan query
still reads its result in one query and
uses `DATE(dateupdate)`; large orphan sets remain a boundedness concern.

On loopback MySQL 8.4.3, three interleaved rounds per engine and mode compared the
v1.1.21 release source `8a96f5f` with the v1.1.22 candidate. Each case had 43,605
synthetic dispensing rows and an independent simulated clinical writer on the
same tables. The scheduled case used an eight-day window with matching Central
totals. These values show v1.1.21 → v1.1.22. Agent CPU, peak RSS, run duration and
summed SQL time are trial medians. Writer latency includes the local round trip
and uses pooled samples. It is a measure of delayed writes, not an engine-only
lock timer. Per-statement MySQL CPU was unavailable in this configuration.

| Engine and sync mode | Source queries | SQL time (s) | Run time (s) | Agent CPU (s) | Peak RSS (MiB) | Writer p95 / max (ms) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| MyISAM scheduled | 19 → 96 | 2.87 → 16.16 | 3.02 → 18.34 | 0.38 → 5.75 | 85 → 170 | 1,186 / 3,667 → 43 / 2,838 |
| InnoDB scheduled | 19 → 96 | 1.66 → 8.76 | 1.91 → 13.96 | 0.42 → 6.19 | 85 → 159 | 8.3 / 47 → 12.0 / 175 |
| MyISAM manual | 96 → 96 | 18.49 → 23.44 | 19.49 → 25.31 | 5.69 → 6.58 | 156 → 170 | 52 / 3,166 → 34 / 3,666 |
| InnoDB manual | 96 → 96 | 7.72 → 8.16 | 10.87 → 14.20 | 6.00 → 6.28 | 156 → 160 | 8.2 / 56 → 12.8 / 138 |

The scheduled reader now streams the rolling window instead of skipping it on
matching aggregate counts. The fivefold increase in scheduled reads and the
increase in sustained source load block rollout. The first InnoDB run showed a
longer writer tail; the follow-up did not reproduce that direction. MyISAM
exhibited seconds-long writes in both versions despite the lack of explicit
source locks. Preserve the exact receipt and reconciliation guarantees when
reducing scheduled work. Re-run the two-engine gate before For-dev installation.

Three additional scheduled trials on the same local MySQL instance measured
process-wide server CPU and working set from the PID listening on 3306. This
includes the simulated writer. Median CPU per run rose from 2.16 to 10.55 seconds
on MyISAM and from 0.63 to 4.58 seconds on InnoDB. Median peak server working set
was 389 → 392 MiB and 397 → 396 MiB respectively. The listener did not own port
3333. The scheduled query increase reproduced on both engines.

The extracted v1.1.22 executables also passed a separate signed loopback UAT
using synthetic JHCIS rows and a Central fixture. Changes between count and
read produced 43,588 → 43,589, 43,603 → 43,604 and 43,605 → 43,604 with 88
receipts and a completed watermark. Lost completion response replay committed
once. A changed chunk 88 on a legacy manifest was refused. A new narrower
manual batch superseded it without purge or forced completion and retained the
deferred manifest and old receipt. This test did not install the package.

The `/sync` and `/admin/agents` controls use the same manual-range server
action. Submitting both form shapes to that action in a disposable Central
fixture retained the same healthy command reference. Verify remained pending
during manual sync, and a known chunk 88 failure authorized a replacement for
the same range. The existing local regressions also exercised pause, worker
restart, offline recovery and an interrupted updater with fixtures. The two
pages were checked at their shared action boundary, without browser clicks.

### v1.1.22 Phase 2.1 scheduled-read optimization (local)

The prior scheduled fast path called `narrowToMissing`, pairing the JHCIS monthly
tally with `sync/audit`. It skipped equal totals. Phase 1 removed that shortcut
from normal completion and every fresh scheduled window reached `countUsage`,
`streamUsage`, orphan lookup and drug-master extraction. This is the source
of the increase from 19 to 96 reads in the Phase 2 fixture.

Phase 2.1 groups schema metadata discovery into one scoped read, reuses the
server version from the existing charset check, and leaves the full-table
orphan-count diagnostic in `agent doctor`. Routine sync, heartbeat and Verify
do not repeat that diagnostic. A scheduled window with a valid watermark
reads only the upper source bound when needed. A `COMPLETING` manifest can
retry its existing Central completion after checking the facility, durable
chunks and receipts, without opening JHCIS. Fresh, legacy and incomplete
extractions still validate the actual source. The historical upload and
receipt rules are unchanged.

The existing Central audit returns monthly row counts only. The existing
recovery probe validates a batch identity and invalidation, while an exact
completion replay confirms the earlier commit. Neither proves that all the
current source keys and values are still present in Central. An equal total can
hide an edited quantity or a missing key offset by a surplus key. Fresh
nonempty windows therefore still require record-level extraction with the
current contract. The Phase 2 orphan extraction query remains unpaginated.
It materializes unmatched rows within the requested window and can still hold
a MyISAM read lock while the statement runs. This query was measured with the
same fixture shape and was kept out of the optimization.

The comparative fixture ran 48 trials on the Phase 2 host with the same
43,605-row dataset and concurrent simulated clinical writer. Each version ran
three times per engine and scenario. The new-record scenario adds one row.
Numbers compare v1.1.21 with optimized v1.1.22. Reads and SQL times are medians.
Writer p95 and maximum pool the active samples from the three trials.

| Engine | Scheduled case | Read queries | SQL time (s) | Writer p95 / max (ms) |
| --- | --- | --- | --- | --- |
| MyISAM | Unchanged | 19 → 81 | 2.23 → 10.98 | 1774.1 / 2750.0 → 59.9 / 2035.3 |
| MyISAM | New record | 97 → 81 | 13.04 → 9.87 | 44.9 / 1895.3 → 42.4 / 1777.5 |
| MyISAM | Changed record | 19 → 81 | 2.52 → 10.34 | 1919.9 / 2185.8 → 43.3 / 1726.6 |
| MyISAM | Missing Central key offset by surplus | 19 → 81 | 2.14 → 10.27 | 1704.4 / 1787.3 → 47.6 / 1568.5 |
| InnoDB | Unchanged | 19 → 81 | 0.57 → 4.44 | 6.17 / 27.8 → 6.32 / 62.6 |
| InnoDB | New record | 97 → 81 | 5.00 → 4.04 | 7.97 / 150.5 → 6.03 / 31.9 |
| InnoDB | Changed record | 19 → 81 | 0.55 → 4.45 | 4.42 / 7.68 → 6.67 / 28.1 |
| InnoDB | Missing Central key offset by surplus | 19 → 81 | 0.66 → 4.04 | 4.91 / 17.5 → 11.5 / 110.8 |

The candidate synchronized each edited value and restored each missing key in
all three trials per engine. v1.1.21 skipped both cases because the monthly
counts matched. The candidate left surplus Central keys intact. The
new-record case reduced reader queries by 16.5% and cumulative read time by
24.3% on MyISAM and 19.1% on InnoDB.

**Phase 2.2 NO-GO.** Unchanged windows increased MySQL process CPU from
2.20 to 9.48 seconds on MyISAM and from 0.50 to 4.70 seconds on InnoDB.
MySQL peak working set stayed within 0.3% across the cases. For unchanged
windows, Agent peak RSS rose from 85.4 to 162.6 MiB on MyISAM and from 85.6
to 156.8 MiB on InnoDB. MyISAM cumulative table write-lock time for that
case rose from 2.10 to 4.20 seconds even as the pooled p95 fell. The candidate's
longer run produced many more unblocked writer samples, so p95 alone cannot
establish that contention improved. The MySQL table timer does not capture
InnoDB row lock waits. The remaining fresh-window cost fails the clinical-load
gate. Skipping those reads safely requires source change evidence and
record-level coverage evidence from Central for the same window.

The local regression run passed 742/742, with the live-JHCIS pipeline
excluded. Focused regressions passed 72/72. Lint, Web and Agent typechecks,
production Web build and `git diff --check` passed. The isolated TiDB fixture
again held the two-slot maximum with eight contenders and verified release,
cancellation, expiry, duplicate delivery and Agent compatibility.

### v1.1.22 Phase 2.1.1 reporting consistency policy (local)

Scheduled sync with a saved watermark reads from the watermark minus the
configured reprocessing days, clamped to the configured start-date floor,
through the current sync calendar date. It does not discover the historical
MIN/MAX, estimate a row count, or run a monthly reconciliation query. A
scheduled batch sends zero in the existing `recordsRead` estimate field when
no estimate was taken. The extracted row count and Central receipt counters
carry the actual totals. Initial collection without a watermark and explicit
manual sync retain their range and optional progress estimate behavior.

Normal completion requires extraction EOF, the durable chunk ledger and
matching upload receipts, hashes and Central acceptance. Source counts can
change while the reader or uploader is running without invalidating that
batch. The watermark is the end of the processed window after Central
completion. New or edited rows within the reprocessing window can be picked
up on a later cycle. Rows dated before that window need an explicit Manual
Sync. Historical backfill keeps its existing separate rules.

Explicit Verify compares monthly totals and can reprocess a window with a
deficit. Matching totals do not prove key or value equality. A same-count
historical edit requires Manual Sync to reread the range. Verify includes
months present only in Central and reports surplus or other unresolved
differences without deleting records. The exact request acknowledgement
still requires a finished Verify with no unresolved count differences.

The synthetic regression passed 744/744, including the two RPST-05954
estimate-to-extraction cases (43,588 to 43,589 and 43,603 to 43,604).
The focused run passed 74/74. Lint, Agent and Web typecheck, and the
production Web build passed. The live-JHCIS pipeline was excluded.

The Phase 2 benchmark was repeated in 48 trials on the same 43,605-row
fixture with concurrent simulated writes. The benchmark pins the
scheduled end date to compare the same window. The regression suite
separately verifies the automatic calendar end date and absence of a
source bounds query. Values below are medians from v1.1.21 to Phase 2.1.1.

| Scheduled case | Read queries | MyISAM cumulative query time (s) | InnoDB cumulative query time (s) |
| --- | --- | --- | --- |
| Unchanged | 19 → 79 | 2.11 → 7.12 | 0.59 → 4.97 |
| New record | 97 → 79 | 12.48 → 7.44 | 5.49 → 3.86 |
| Changed record | 19 → 79 | 2.31 → 6.97 | 0.59 → 3.85 |
| Missing Central key offset by surplus | 19 → 79 | 2.17 → 7.53 | 0.74 → 3.71 |

The candidate sent the changed value and missing key on all three trials
per engine. In the unchanged case, MySQL process CPU rose from 2.00 to
7.23 seconds on MyISAM and from 0.66 to 3.45 seconds on InnoDB. MyISAM
aggregate table write-lock time increased from 1.98 to 2.53 seconds. Its
pooled writer p95 fell from 1,724.5 to 43.6 ms across 52 and 1,312 samples,
respectively. InnoDB writer p95 rose from 4.80 to 8.69 ms. Its worst measured
write in the changed-record case rose from 10.8 to 94.3 ms. The table
lock measure does not include InnoDB row lock waits.

**Phase 2.2 remains NO-GO.** The routine reader now avoids two more queries
than in Phase 2.1. The source CPU and contention measurements still fail the
clinical-load gate for this populated reprocessing window.

### v1.1.22 Phase 2.2 realistic workload check (local)

The fixture uses 198 dispensing rows on ordinary days and 600 on one clinic
day per week. Each scheduled/catch-up window includes the existing seven
reprocessing days. Three trials per engine and window ran against disposable
loopback fixtures with one simulated clinical writer. These are per-facility
measurements. The ten clinics use separate JHCIS databases.

| Nominal window | Rows read | Queries | MyISAM write p95 / max (ms) | InnoDB write p95 / max (ms) |
| --- | --- | --- | --- | --- |
| 1 day | 2,388 | 9 | 58.6 / 86.7 | 7.4 / 26.2 |
| 3 days | 2,784 | 11 | 4.2 / 111.4 | 5.9 / 36.8 |
| 7 days | 3,576 | 11 | 57.2 / 103.2 | 9.8 / 158.9 |
| 30 days | 9,738 | 23 | 54.8 / 300.1 | 8.1 / 23.1 |

At 30 days, median cumulative read time and MySQL process CPU were
1.27 seconds and 1.13 seconds on MyISAM, and 0.87 seconds and 0.59 seconds
on InnoDB. Agent peak RSS medians were 118.1 and 116.8 MiB respectively.
MySQL working set stayed below 476 MiB in the measured cases.
The MyISAM 30-day writer had an idle p95 of 6.2 ms and cumulative table
write-lock time during the run of 707.2 ms. The table timer does not include
InnoDB row lock waits. The 43,605-row stress fixture and Phase 2.1.1
contention results remain part of the release evidence.

The installed bundle passed both RPST-05954 estimate mismatches, one
below-estimate extraction, lost completion acknowledgement with one Central
commit, and legacy sequence 88 conflict with exact supersession and the old
receipt preserved. This validates delivery and recovery. The realistic
MyISAM contention and earlier stress result keep the clinical-load gate
open and Phase 3 at NO-GO.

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
