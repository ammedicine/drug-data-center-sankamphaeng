# API — Central API สำหรับ Agent

Base URL: `https://<central>/api/agent`
ทุก endpoint ยกเว้น `/enroll` ต้องลงลายเซ็น HMAC

## 1. การลงลายเซ็น

Header ที่ต้องส่งทุกครั้ง:

| Header | ค่า |
|---|---|
| `X-Agent-Key` | keyId ที่ได้ตอน enroll |
| `X-Agent-Timestamp` | unix seconds (เพี้ยนได้ไม่เกิน `AGENT_SIGNATURE_MAX_SKEW_SECONDS`, ค่าเริ่มต้น 300) |
| `X-Agent-Nonce` | สุ่ม 16–64 ตัวอักษร ใช้ได้ครั้งเดียว |
| `X-Agent-Signature` | HMAC-SHA256 (hex) |
| `X-Agent-Version` | เวอร์ชัน Agent |

ข้อความที่นำมาลงลายเซ็น (`buildSigningString`):

```
METHOD \n path \n timestamp \n nonce \n sha256(body)
```

`signature = HMAC_SHA256(secret, signingString)`

การลงลายเซ็นผูกกับ **method + path + เวลา + nonce + เนื้อหา** ครบทั้งห้าอย่าง
จึงกันทั้ง replay, การแก้ payload และการยิงข้าม endpoint

Server ปฏิเสธเมื่อ: header ไม่ครบ (401), เวลาเพี้ยนเกินกำหนด (401), ลายเซ็นผิด (401),
nonce ซ้ำ (409 `REPLAY_DETECTED`), agent ถูกถอนสิทธิ์ (403), เกิน rate limit (429)

**สำคัญ:** `facility_id` ที่ client ส่งมาไม่ถูกใช้เลย — facility มาจาก credential ที่ผ่านการยืนยันแล้ว
และ `pcucode` ที่ Agent รายงานต้องตรงกับ `facilities.jhcis_pcucode` มิฉะนั้น 403 `PCUCODE_MISMATCH`

## 2. Endpoints

### POST /api/agent/enroll  (ไม่ลงลายเซ็น — ใช้ token ครั้งเดียว)

```json
{ "token": "ENR-...", "hostname": "PC-RPST-01", "installationId": "...",
  "agentVersion": "1.0.0", "pcucode": "05957" }
```

ตอบกลับ (แสดง secret ครั้งเดียวเท่านั้น):

```json
{ "agentId": "...", "keyId": "AK...", "secret": "...",
  "facility": { "id": "...", "code": "RPST-01", "name": "...", "pcucode": "05957" },
  "syncIntervalMinutes": 60, "reprocessDays": 7 }
```

Error: `INVALID_TOKEN` 401 · `TOKEN_USED` 409 · `TOKEN_EXPIRED` 410 · `PCUCODE_MISMATCH` 403

### POST /api/agent/heartbeat

ส่งสถานะ + schema report (ไม่มี credential ของ JHCIS ไม่มีข้อมูลผู้ป่วย)

```json
{ "agentVersion": "1.0.0", "hostname": "...", "installationId": "...",
  "status": "ONLINE", "jhcisConnected": true, "pcucode": "05957",
  "mysqlVersion": "5.6.45", "jhcisVersion": null,
  "schemaReport": { ... }, "pendingBatches": 0 }
```

ตอบ `{ ok, serverTime, config }` — `config` คือค่าที่ Central อนุมัติให้ Agent ใช้

ถ้ามีคำสั่งอัปเดตที่ `SUPER_ADMIN` สร้างให้ Agent นี้โดยเฉพาะ `config.updateCommand` จะมี
`id`, server-derived `agentId`, `targetVersion`, `assetName`, optional `size` และ `sha256` ที่ pin ไว้
Agent v1.1.19 ใช้ tuple นี้เป็น authorization แบบ exact-match; `GET /api/agent/update` เป็นเพียง
published-release discovery/verification metadata และไม่อนุญาตให้ scheduled check ติดตั้งเอง
Agent รุ่นเก่าจะ ignore field `agentId` เพิ่มเติม จึงยังรับ response แบบ backward-compatible

**Verify acknowledgement (v1.1.22 candidate).** When the authenticated Agent
advertises `capabilities.verifyRequestAck`, `config.verifyRequestId` identifies
the queued Verify for that Agent. The worker returns the same value in optional
`verifyAcknowledgedRequestId` on its next normal heartbeat after a successful
Verify. The Agent persists the result across restart and response loss. Central
clears `agents.verify_requested_at` only if the acknowledged identity still
matches. `syncRanAt` continues to report ordinary sync and does not acknowledge
Verify for this capability. Concurrent Verify clicks coalesce while the request
is pending. The identifier is a UTC second-precision timestamp in ISO format
with `.000Z`. An older Agent still receives its original `verifyRequested`
boolean and TTL semantics. This extension adds neither an endpoint nor a migration.
Central uses the existing Agent heartbeat write for the comparison and clear,
with a single bounded read for replies to heartbeats carrying an acknowledgement.

### GET /api/agent/config

ตอบ `AgentConfigResponse`: facility, `expectedPcucode`, `syncIntervalMinutes`,
`reprocessDays`, `lastSyncedVisitDate` (watermark), `uploadChunkSize`, `disabled`,
`syncRequested` — เป็น true เมื่อผู้ดูแลกด "สั่งซิงก์เดี๋ยวนี้" บนเว็บ Agent จะเห็นค่านี้จาก
heartbeat รอบถัดไป (**ปกติภายใน 30 วินาที** ตาม `HEARTBEAT_INTERVAL_SECONDS`) แล้วเริ่มซิงก์ทันที
— Central เรียกเข้า LAN ของ รพ.สต. ไม่ได้ จึงต้องเป็น pull เท่านั้น
ถ้าเครื่องหลับ ปิด หรือเน็ตหลุด ไม่มีการรับประกัน 30 วินาที คำสั่งจะค้างรอจนกว่า agent จะกลับมา

### POST /api/agent/sync/start

```json
{ "batchRef": "SYNC-20260904-000001", "mode": "INCREMENTAL",
  "rangeFrom": "2026-08-01", "rangeTo": "2026-09-04",
  "pcucode": "05957", "recordsRead": 1234 }
```

ตอบ `{ batchId, resumed, uploadChunkSize }` — เรียกซ้ำด้วย `batchRef` เดิมได้ (`resumed: true`)

### POST /api/agent/sync/upload

```json
{ "batchRef": "SYNC-20260904-000001", "chunkRef": "SYNC-20260904-000001:000001",
  "payloadSha256": "<64 lowercase hex>", "pcucode": "05957", "sourceVersion": "5.6.45",
  "drugs": [ { "drugCode": "P76", "drugName": "DICLOXACILLIN", "drugType": "01", ... } ],
  "records": [ { "visitNo": 132449, "drugCode": "P76", "drugName": "...",
                 "drugType": "01", "quantity": 20, "unit": "009",
                 "clinic": null, "usageDate": "2026-08-07" } ] }
```

ตอบ `{ accepted, rejected, rejects: [{ recordKey, reason }] }`
สูงสุด 500 records ต่อครั้ง · แถวที่ผิดถูกปฏิเสธรายแถว ไม่ทำให้ทั้ง batch ล้ม
Agent ที่รองรับ `idempotentUploadChunk` ส่ง `chunkRef` และ `payloadSha256` เป็นคู่ โดย Central
คำนวณ hash จาก payload ซ้ำเอง ถ้า receipt เดิมเสร็จแล้วและ hash ตรงกันจะคืนผลเดิมโดยไม่ประมวลผล
หรือเพิ่ม counter/reject ซ้ำ; ถ้า `chunkRef` เดิมแต่ hash ต่างกันตอบ `409 CHUNK_PAYLOAD_CONFLICT`.
Concurrent duplicate ถูก serialize แล้วคืน stored result หลัง request แรก commit; ถ้ายังพิสูจน์
completion ของ receipt สถานะ `PROCESSING` ไม่ได้ ให้ตอบ `503 CHUNK_IN_PROGRESS` เพื่อ retry โดย
เก็บ queue เดิม และ database failure จะ rollback fact, reject, counter และ receipt พร้อมกัน

Agent รุ่นเก่าที่ไม่ส่งทั้งสอง field ยังใช้ legacy path เดิมได้: `record_key` ป้องกัน fact row ซ้ำ
แต่ไม่ได้รับประกัน chunk-processing idempotency สำหรับ counter/reject

### POST /api/agent/sync/complete

```json
{ "batchRef": "...", "status": "COMPLETED", "recordsRead": 1234,
  "recordsSent": 1234, "lastVisitDate": "2026-09-04", "errorMessage": null }
```

`COMPLETED` จะเลื่อน watermark `agents.last_synced_visit_date` ภายใน transaction เดียวกับการปิด batch
คำขอซ้ำจะสำเร็จแบบ idempotent เฉพาะเมื่อ authenticated Agent, facility, `batchRef`, terminal status,
จำนวน records, completion watermark และ error payload ตรงกับผลเดิมทุกค่า แล้วตอบ
`{ "ok": true, "replayed": true }` โดยไม่เพิ่ม `syncCount`, ไม่เขียน audit และไม่เลื่อน watermark ซ้ำ
ถ้า identity หรือ payload ต่างกันตอบ `409 SYNC_COMPLETION_CONFLICT` และไม่แก้สถานะใด ๆ Agent รุ่น
v1.1.16 ยังใช้ first-completion response `{ "ok": true }` แบบเดิมได้และไม่ต้องรู้จัก field `replayed`

For the v1.1.22 candidate, the request fields are unchanged. `recordsRead` matches
the estimate on `sync/start`. `recordsSent` is the actual receipt-backed count and
may be lower or higher than `recordsRead`. On new ordinary completions for Agent
v1.1.22 or later, Central validates batch-scoped receipts and fact ownership in the
existing facility transaction before advancing the watermark. Coverage conflicts
return the existing `409 SYNC_COMPLETION_CONFLICT`. Exact completion replays and
v1.1.21 first completions retain their previous response contract. Deploy the
matching Central before upgrading the canary. No database migration is required.

### Purge / explicit normal sync (Phase 1, released in v1.1.21)

- Heartbeat ส่ง `manualSyncBatchRef` แบบ optional พร้อมช่วงเดิมของ `syncRequestedFrom/To`.
  Agent รุ่นที่ไม่รองรับ field นี้จะไม่รับคำสั่ง manual รูปแบบใหม่ผ่าน legacy boolean.
- `sync/start` รองรับ `supersedesBatchRef` สำหรับ normal batch ใหม่ของ Agent เดียวกัน แม้ช่วงต่างกัน.
  Central ยืนยันด้วย `supersededBatchRef`; การล้างไฟล์ฝั่ง Agent ยังต้องผ่าน coverage และ completion.
  ตรวจสถานะ orphan แบบไม่เปิด batch ผ่าน `checkOnly: true` เฉพาะเมื่อ config มี
  `safeSyncRecovery: true`; เมื่อ rehome, `orphanSourceBatchRefs` ถูกตรวจซ้ำใน transaction ที่เปิด batch
- Batch ที่ถูก invalidate ตอบ `409 BATCH_INVALIDATED` ที่ start/upload/complete ก่อนคืนผล receipt.
  การส่งวันรับบริการนอกช่วงของ batch ถูกปฏิเสธด้วย `422 RECORD_OUTSIDE_BATCH`.

Migration 0017 ต้องครบก่อนใช้ Central รุ่นนี้ Agent v1.1.20 ยังใช้ normal sync และ heartbeat เดิมได้
ส่วน Web manual command แบบ durable ใช้ Agent v1.1.21 ขึ้นไป ดู [Sync contract](SYNC.md#purge--sync-recovery-v1121)
สำหรับการตรวจช่วงวันและเงื่อนไขเก็บหรือล้าง queue และ receipts ระหว่าง recovery

## 3. รูปแบบ error

```json
{ "error": { "code": "PCUCODE_MISMATCH", "message": "..." } }
```

## 4. Web API

`GET /api/reports/drug-usage/export?from&to&drugType&q&facility` → CSV (UTF-8 + BOM)
ใช้ session ของผู้ใช้ และผ่าน `resolveFacilityScope()` เหมือนหน้าจอทุกประการ

## 5. Global Sync Start Date protocol (additive Central contract implemented)

`POST /api/agent/heartbeat` รับ field optional เพิ่มเติมโดยไม่เปลี่ยน contract เดิม:

```json
{"appliedGlobalSyncStartDateRevision": 3}
```

ค่าต้องเป็น positive integer หรือ `null` และ Central บันทึกเฉพาะ revision ที่ใหม่กว่า โดยผูกกับ
Agent identity จาก HMAC credential ที่ authenticate แล้ว ไม่รับ Agent/facility identity จาก body
เมื่อมี policy response `config` จะมี field optional:

```json
{
  "globalSyncStartDatePolicy": {
    "schemaVersion": 1,
    "desiredDate": "2025-10-01",
    "desiredRevision": 3,
    "activeDate": null,
    "activeRevision": 0
  }
}
```

ถ้าไม่มี policy row จะ omit `globalSyncStartDatePolicy` และ Agent ทำงานแบบ legacy โดยไม่ต้อง
acknowledge Agent รุ่น Phase E อาจส่ง `queueTelemetry` และ `historicalBackfillReport` แบบ optional;
การ omit ต้องคง nullable telemetry เป็น `NULL` ไม่ตีความเป็นศูนย์ รายละเอียด exact request binding
อยู่ใน [GLOBAL_SYNC_BACKFILL.md](GLOBAL_SYNC_BACKFILL.md)

- `syncStartDate` capability/field เดิมไม่ถูกเปลี่ยนความหมาย
- ถ้าไม่มี global policy row Central ต้องไม่บังคับให้ Agent acknowledge และ Agent ต้องทำงานแบบ
  legacy ต่อด้วย local/default `syncStartDate`
- field ใหม่ต้องเป็น optional เพื่อให้ Agent รุ่นเก่าและ Central ที่อยู่ระหว่าง staged rollout ทำงานร่วมกันได้
- policy revision เป็นคนละค่ากับ pause `controlRevision`
- identity ของ acknowledgement มาจาก HMAC credential ที่ผ่านการยืนยันแล้วเท่านั้น

เมื่อมี active floor แล้ว endpoint `sync/start` และ `sync/upload` ตรวจ floor ก่อนเปลี่ยน
batch, counter, reject หรือ usage state ถ้า request/chunk มีข้อมูลต่ำกว่า active floor ให้ปฏิเสธทั้งชุด:

```http
HTTP/1.1 503 Service Unavailable
Retry-After: 45
Content-Type: application/json

{"error":{"code":"GLOBAL_SYNC_START_DATE_ENFORCED","message":"..."}}
```

ห้ามตอบ `2xx` พร้อมกรอง record ต่ำกว่า floor เงียบ ๆ และห้ามใช้ `4xx` เพราะ Agent ปัจจุบัน
ถือ `4xx` ถาวรและอาจย้ายคิวไป failed ส่วน `503` + `Retry-After` รักษา retry compatibility

Historical backfill จะใช้ `MANUAL_RANGE`/reconciliation ที่มีอยู่ ไม่สร้าง push API จาก Central
และเปิดได้เมื่อ Agent รายงานทั้ง `remoteSyncStartDate` และ `idempotentUploadChunk` เท่านั้น
คำสั่งส่งกลับผ่าน heartbeat เดิมและ pause exception ใช้ได้เฉพาะ request/batch ที่ตรงกันเท่านั้น
forward-date operation ไม่ต้องรอ capability หลัง
## Fleet remote diagnostics (v1.1.23 Phase 1)

`POST /api/admin/agent-diagnostics` requires a valid SUPER_ADMIN session
and same-origin JSON containing the exact Agent ID and a line limit of
100, 300 or 500. It starts one short-lived request per Agent.
`GET /api/admin/agent-diagnostics` reads the request using the Agent ID
and request ID under the same requesting SUPER_ADMIN identity.
Responses are private and non-cacheable.

When enabled, an authenticated capable Agent may receive the optional
`config.diagnosticsCommand` on its existing heartbeat. The command only
contains a request ID, line limit and deadline. The optional
`diagnostics` heartbeat field returns that request ID with a sanitized
snapshot or an unavailable status. Central validates the bounded event
format and the exact Agent, request and expiration. Duplicate results
cannot overwrite an accepted result. Older Agents continue as before.
See [Agent Diagnostics](AGENT.md#remote-diagnostics-in-fleet-v1123-phase-1)
and [storage and expiry](DATABASE.md#temporary-agent-diagnostics-v1123-phase-1).
