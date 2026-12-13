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

รุ่นเผยแพร่ก่อนหน้าคือ v1.1.20 ซึ่งแก้ PAUSED GUI control-card crash และคง controlled-update,
manifest trust-chain, readiness/repair และ state/queue preservation ของ v1.1.19 ทั้งหมด

[v1.1.21](https://github.com/ammedicine/drug-data-center-sankamphaeng/releases/tag/v1.1.21)
เผยแพร่แล้วสำหรับ Purge / Sync Recovery คำสั่งที่ใช้สร้าง candidate เดิมคือ
`.\installer\build.ps1 -Version 1.1.21` ตัวเผยแพร่สร้างจาก clean commit ที่ตรงกับ tag แล้วตรวจ
SHA-256 ของ installer, manifest และทุก component ก่อนและหลังเผยแพร่
Central ต้องมี migration 0017 ก่อน rollout รุ่นนี้ ดู [ผลตรวจและ fleet ที่เหลือ](../../docs/DEPLOYMENT.md#production-closeout-2026-12-11)

การทดสอบ Inno upgrade จริงต้องใช้ Windows VM/Sandbox แยก หรือ dedicated Dev host ที่เจ้าของ
อนุมัติและพิสูจน์ network isolation ก่อนเปิด installer เพราะ installer ใช้ AppId,
Scheduled Task และ ProgramData ของเครื่องร่วมกัน แม้กำหนด `/DIR` เป็นโฟลเดอร์อื่น
กรณี dedicated Dev host ให้ตรวจว่าไม่มี Agent อื่นบนเครื่อง คง Local Central/fixture ไว้
หยุด Agent หลังทดสอบ และคืนค่าการแยกเครือข่ายเดิมก่อนอนุญาตให้ reconnect

การอัปเกรดต้องคง AppId ของ installer และเก็บ `%ProgramData%\SDCAgent` ไว้ทั้งหมด ซึ่งรวม
credential, enrollment, facility/Agent identity, settings, watermark, queue/failed/quarantine,
normal-sync recovery manifest/receipts, historical backfill context, updater และ pause state
ห้ามทดสอบทับ production Agent

## หลังติดตั้งที่ รพ.สต.

1. เปิดโปรแกรม → แท็บ **ตั้งค่า** → กรอกการเชื่อมต่อ JHCIS (ผู้ใช้ที่มีสิทธิ์ SELECT เท่านั้น)
2. กรอก **รหัสลงทะเบียน** ที่ได้จากผู้ดูแลส่วนกลาง แล้วกดลงทะเบียน
3. ตั้งตารางการซิงก์ (ทุก N นาที หรือเวลาที่กำหนด เช่น 08:00, 16:30)
4. เปิด "เปิดโปรแกรมอัตโนมัติเมื่อเริ่มเครื่อง" ไว้ โปรแกรมจะย่อลงถาดระบบและทำงานเอง
## SDC Agent branding (v1.1.23 Phase 2)

`agent/gui/branding/sdc-agent.ico` and `sdc-agent-tray.png` are byte-for-byte
copies from the owner-approved asset set. The desktop ICO provides 16, 20,
24, 32, 48, 64, 128 and 256 px frames. PyInstaller embeds the Windows icon
and the two GUI resources directly in `SDCAgent.exe`; the existing component
manifest therefore covers both under the GUI component's hash. Inno Setup
uses the same ICO for the installer and points Desktop and Start Menu
shortcuts to the EXE icon. No separate runtime branding directory needs
to be created on an installed machine.

Run `python agent/gui/branding_test.py` with the GUI dependencies to
check ICO frames and transparency, the tray glyphs and the status mapping.
For visual review, compare the five tray states at 16, 20 and 24 pixels
against light and dark taskbars. Local preview sizes approximate 100%,
125% and 150% DPI. Native scaling and an actual installer upgrade remain
review steps for an isolated Windows test machine.

## v1.1.24 — Compact GUI and refreshed shortcuts

The Windows installer packages the approved ICO separately for Desktop and
Start Menu shortcuts. The icon filename incorporates its content digest so
Windows resolves a new icon location when the artwork changes. Existing
installer-managed shortcuts are refreshed in place and keep the Agent EXE as
their target. A fresh installation still offers the optional Desktop shortcut.
The app, tray icon, launch arguments, installation path and task names retain
their existing roles.

Upgrade over the existing Agent to preserve enrollment and ProgramData.
For a new installation, enter the database settings and enrollment token in
**Connection**, then configure the schedule in **Settings**. The compact GUI
uses the same provider configuration and operational controls.

Publish the installer, component manifest and all four named component
assets together. v1.1.24 was initially held out of Latest and promoted after
the owner accepted the installed For-dev GUI, navigation, both refreshed
shortcuts and System Tray behavior. The upgrade preserved the startup
shortcut, both scheduled tasks and the original data and configuration.
See the [release closeout](../../docs/DEPLOYMENT.md#v1124-release-closeout-2026-12-13)
for verified hashes and the operational limits of the canary.
