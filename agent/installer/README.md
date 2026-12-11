# ตัวติดตั้ง Agent สำหรับ รพ.สต.

โฟลเดอร์นี้สร้าง **ตัวติดตั้ง Windows (.exe)** ที่รวมทุกอย่างไว้ให้แล้ว
เจ้าหน้าที่ รพ.สต. ดับเบิลคลิกติดตั้ง แล้วใช้งานผ่านหน้าจอได้ทันที
ไม่ต้องติดตั้ง Node.js หรือ Python ที่เครื่องปลายทาง

## สิ่งที่ตัวติดตั้งวางลงเครื่อง

```
C:\Program Files\SDC Agent\
  SDCAgent.exe        โปรแกรมหน้าจอ (CustomTkinter) + ไอคอนถาดระบบ
  app\agent.js        ตัว agent (bundle จาก TypeScript)
  runtime\node.exe    Node runtime แบบพกพา
  .env                ค่าเชื่อมต่อ JHCIS (แก้ผ่านหน้าจอได้)
%ProgramData%\SDCAgent\    ข้อมูลใช้งาน (คิว, บันทึก, สถานะ, credential)
```

## เครื่องมือที่ต้องมี "ที่เครื่องผู้พัฒนา" เท่านั้น

| เครื่องมือ | ใช้ทำอะไร | ลิงก์ |
|---|---|---|
| Node.js 18+ | bundle ตัว agent | https://nodejs.org |
| Python 3.11-3.13 | build หน้าจอเป็น .exe | https://python.org |
| Inno Setup 6 | ประกอบเป็นตัวติดตั้ง | https://jrsoftware.org/isdl.php |

> เครื่อง build ปัจจุบันมี Inno Setup 6 ที่ `%LOCALAPPDATA%\Programs\Inno Setup 6\ISCC.exe`;
> สคริปต์ยังรองรับตำแหน่งมาตรฐาน `C:\Program Files (x86)\Inno Setup 6\ISCC.exe`

## ขั้นตอน build

```powershell
cd agent
.\installer\build.ps1              # ทำครบทุกขั้นตอน
.\installer\build.ps1 -Version 1.1.19  # สร้าง unpublished release candidate แบบระบุ version
.\installer\build.ps1 -SkipInstaller   # ข้ามขั้นตอน Inno Setup
```

สคริปต์จะทำตามลำดับ:

1. `npm ci` แล้ว bundle `src/cli.ts` เป็น `build/app/agent.js` ด้วย esbuild
2. ดาวน์โหลด Node runtime แบบพกพา (ถ้ายังไม่มีใน `build/runtime`)
3. PyInstaller build `gui/sdc_agent_gui.py` เป็น `SDCAgent.exe`
4. สร้าง deterministic component manifest และ component assets สำหรับ pre-update integrity
5. ISCC ประกอบทุกอย่างเป็น `installer/output/SDCAgent-Setup-x.y.z.exe`

ตั้งแต่ v1.1.19 release ต้องเผยแพร่ installer พร้อม `SDCAgent-Manifest-x.y.z.json` และไฟล์
`SDCAgent-Component-*` ที่สคริปต์สร้างทั้งหมด Central จะผูก SHA-256 ของ manifest เข้ากับ
คำสั่งอัปเดตแบบ exact release และ Agent จะเชื่อ component hash หลังตรวจ manifest แล้วเท่านั้น
component ที่ซ่อมจะถูกวางใน staging; updater ไม่เขียนทับ live Program Files ระหว่าง preparation
และไม่รวมไฟล์ mutable ใต้ `%ProgramData%\SDCAgent` ใน manifest

ข้อจำกัด bootstrap: การอัปเกรด v1.1.18 → v1.1.19 ยังทำงานด้วย updater ของ v1.1.18 จึงไม่ได้
รับ pre-update readiness ย้อนหลัง กลไกนี้เริ่มปกป้องการอัปเดตที่เริ่มจาก v1.1.19 เป็นต้นไป

รุ่นเผยแพร่ปัจจุบันคือ v1.1.20 ซึ่งแก้ PAUSED GUI control-card crash และคง controlled-update,
manifest trust-chain, readiness/repair และ state/queue preservation ของ v1.1.19 ทั้งหมด

v1.1.21 เป็น release candidate สำหรับ Purge / Sync Recovery. สร้างด้วย
`.\installer\build.ps1 -Version 1.1.21` และตรวจ SHA-256 ของ installer, manifest และทุก
component ก่อน review. เตรียม Central และ migration 0017 ก่อน rollout Agent รุ่นนี้.
การทดสอบ Inno upgrade จริงต้องอยู่ใน Windows VM/Sandbox แยก เพราะ installer ใช้ AppId,
Scheduled Task และ ProgramData ของเครื่องร่วมกัน แม้กำหนด `/DIR` เป็นโฟลเดอร์อื่น.

การอัปเกรดต้องคง AppId ของ installer และเก็บ `%ProgramData%\SDCAgent` ไว้ทั้งหมด ซึ่งรวม
credential, enrollment, facility/Agent identity, settings, watermark, queue/failed/quarantine,
normal-sync recovery manifest/receipts, historical backfill context, updater และ pause state
ห้ามทดสอบทับ production Agent

## หลังติดตั้งที่ รพ.สต.

1. เปิดโปรแกรม → แท็บ **ตั้งค่า** → กรอกการเชื่อมต่อ JHCIS (ผู้ใช้ที่มีสิทธิ์ SELECT เท่านั้น)
2. กรอก **รหัสลงทะเบียน** ที่ได้จากผู้ดูแลส่วนกลาง แล้วกดลงทะเบียน
3. ตั้งตารางการซิงก์ (ทุก N นาที หรือเวลาที่กำหนด เช่น 08:00, 16:30)
4. เปิด "เปิดโปรแกรมอัตโนมัติเมื่อเริ่มเครื่อง" ไว้ โปรแกรมจะย่อลงถาดระบบและทำงานเอง
