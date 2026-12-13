"""
Headless check of the desktop app's plumbing: paths, agent command resolution,
settings and state files, one real CLI call - and every state the screen can
be in.

The window cannot be opened on a build machine or a locked desktop, so the
parts that decide what the screen says live in theme.py as pure functions.
This exercises them against the situations that actually happen at a รพ.สต.:
never enrolled, Central unreachable, JHCIS down, a sync at 0%, half done and
finished, rows rejected, chunks stuck in the queue, and an error message far
too long for its label.

    gui\\.venv\\Scripts\\python.exe gui\\smoke_test.py
"""

from __future__ import annotations

import importlib.util
import json
import os
import re
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

HERE = Path(__file__).resolve().parent


def load_app():
    spec = importlib.util.spec_from_file_location("sdc_gui", HERE / "sdc_agent_gui.py")
    module = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    # @dataclass looks the module up in sys.modules while the class is built,
    # so it has to be registered before the module body runs.
    sys.modules["sdc_gui"] = module
    spec.loader.exec_module(module)
    return module


def check(theme) -> list[str]:
    """Returns a list of failures; empty means every scenario mapped correctly."""
    failures: list[str] = []
    now = datetime.now(timezone.utc)
    fresh = (now - timedelta(seconds=5)).isoformat()
    stale = (now - timedelta(seconds=600)).isoformat()
    enrolled = {"facilityCode": "RPST-05957", "facilityName": "รพ.สต.ทดสอบ", "expectedPcucode": "05957"}

    def expect(condition: bool, message: str) -> None:
        if not condition:
            failures.append(message)

    # --- never enrolled -----------------------------------------------------
    items = {i.key: i for i in theme.system_status({}, {}, False, None, now)}
    expect(items["central"].tone == "muted", "not enrolled: Central should be muted, not an error")
    expect("ลงทะเบียน" in items["central"].text, "not enrolled: should say so plainly")
    expect(items["jhcis"].tone == "muted", "not enrolled: JHCIS is unknown, not broken")
    expect(items["worker"].tone == "danger", "worker stopped should be red")

    # --- Central unreachable, JHCIS fine ------------------------------------
    status = {
        "centralState": "NETWORK_ERROR",
        "centralAckAt": stale,
        "jhcisState": "CONNECTED",
        "jhcisCheckedAt": fresh,
    }
    items = {i.key: i for i in theme.system_status(status, enrolled, True, None, now)}
    expect(items["central"].tone == "danger", "Central down should be red")
    expect(items["jhcis"].tone == "ok", "JHCIS must stay green while Central is down")

    # --- credential revoked -------------------------------------------------
    status = {"centralState": "CREDENTIAL_REVOKED", "centralAckAt": stale}
    item = theme.central_status(status, enrolled, now)
    expect(item.tone == "danger", "revoked credential should be red")
    expect("ลงทะเบียนใหม่" in item.detail, "revoked credential should say what to do about it")

    # --- a wrong clock is NOT a revoked credential --------------------------
    # The whole reason 1.1.7 exists: this used to render as "สิทธิ์ถูกเพิกถอน"
    # and sent someone to re-enrol a machine that only needed its clock set.
    status = {"centralState": "CLOCK_SKEW", "centralAckAt": stale}
    item = theme.central_status(status, enrolled, now)
    expect("เพิกถอน" not in item.text, "a clock error must not say the credential was revoked")
    expect("ยกเลิก" not in item.text, "a clock error must not say the credential was cancelled")
    expect("ลงทะเบียนใหม่" not in item.detail, "a clock error must not ask for re-enrolment")
    expect("เวลา" in item.text, "a clock error should say it is about the clock")

    # --- the clock card ------------------------------------------------------
    healthy = theme.clock_status({"clockState": "HEALTHY", "clockSkewSeconds": 2}, now)
    expect(healthy.tone == "ok", "a good clock is green")
    expect(healthy.text == "ปกติ", "a good clock reads ปกติ")

    skewed = theme.clock_status(
        {"clockState": "CLOCK_SKEW", "clockSkewSeconds": -2460}, now
    )
    expect(skewed.tone == "danger", "a skewed clock is red")
    expect("41 นาที" in skewed.detail, "the skew is shown in minutes and seconds")
    expect("เวลาศูนย์กลาง" in skewed.detail, "both clocks are shown side by side")

    failed = theme.clock_status({"clockState": "CLOCK_SYNC_FAILED", "clockSkewSeconds": 2460}, now)
    expect("ตั้งค่าวันที่และเวลา" in failed.detail, "a failed sync tells the operator what to check")

    # --- the update card -----------------------------------------------------
    latest = theme.update_status({"updateState": "NONE", "updateCheckedAt": fresh}, "1.1.7", now)
    expect(latest.tone == "ok", "being up to date is green")
    expect(latest.text == "เป็นเวอร์ชันล่าสุดแล้ว", "being up to date says so")

    blocked = theme.update_status(
        {"updateState": "BLOCKED", "updateLatestVersion": "1.1.8", "updateDetail": "ไม่มี SHA-256"},
        "1.1.7",
        now,
    )
    expect(blocked.tone == "warn", "an update that cannot be verified is a warning")
    expect("1.1.8" in blocked.text, "the blocked update names the version")

    waiting = theme.update_status(
        {"updateState": "READY", "updateLatestVersion": "1.1.8"}, "1.1.7", now
    )
    expect("รอการซิงก์" in waiting.detail, "an update waits for the current sync")

    # --- said connected, but long ago ---------------------------------------
    status = {"centralState": "CONNECTED", "centralAckAt": stale}
    item = theme.central_status(status, enrolled, now)
    expect(item.tone == "warn", "an old acknowledgement must read as stale, not connected")

    # --- JHCIS switched off -------------------------------------------------
    item = theme.jhcis_status({"jhcisState": "UNREACHABLE", "jhcisCheckedAt": fresh}, now)
    expect(item.tone == "danger", "JHCIS unreachable should be red")

    # --- idle ---------------------------------------------------------------
    view = theme.sync_view({}, now)
    expect(view.progress == 0.0, "idle progress should be 0")
    expect(not view.active, "idle must not disable the action buttons")
    expect(view.range_text != "", "idle still needs something in the range line")

    # --- a run at 0%, 50% and 100% -----------------------------------------
    base = {
        "syncPhase": "UPLOADING",
        "rangeFrom": "2026-09-01",
        "rangeTo": "2026-09-06",
        "recordsExpected": 12482,
        "syncStartedAt": (now - timedelta(minutes=3)).isoformat(),
    }
    view = theme.sync_view({**base, "recordsExtracted": 500}, now)
    expect(view.progress == 0.0, "nothing accepted yet means 0%")
    expect(view.active, "a running sync must disable actions")
    expect(view.busy_reason != "", "a disabled action needs a reason on screen")

    view = theme.sync_view({**base, "recordsExtracted": 8500, "recordsAccepted": 6241}, now)
    expect(abs(view.progress - 0.5) < 0.01, f"half delivered should be 50%, got {view.progress}")
    expect(view.percent_text == "50%", f"percent text should be 50%, got {view.percent_text}")
    expect("8,500" in view.counters[0][1], "counters should be grouped with commas")
    expect("12,482" in view.counters[0][1], "counters should show the total read from JHCIS")

    view = theme.sync_view(
        {**base, "syncPhase": "SUCCESS", "recordsExtracted": 12482, "recordsAccepted": 12482}, now
    )
    expect(view.progress == 1.0, "everything delivered should be 100%")
    expect(not view.active, "a finished run must re-enable the actions")

    # Reading always runs ahead of uploading; progress must follow what the
    # centre confirmed, or the bar hits 100% while data is still in flight.
    view = theme.sync_view({**base, "recordsExtracted": 12482, "recordsAccepted": 2000}, now)
    expect(view.progress < 0.2, "progress must track accepted rows, not rows read")

    # --- rejected rows and a stuck queue ------------------------------------
    view = theme.sync_view(
        {
            **base,
            "recordsExtracted": 12482,
            "recordsUploaded": 12482,
            "recordsAccepted": 12480,
            "recordsRejected": 2,
            "pendingChunks": 1,
        },
        now,
    )
    labels = dict(view.counters)
    expect(labels["ปฏิเสธ"] == "2", "rejected rows must be shown, not folded into accepted")
    expect(labels["ศูนย์กลางรับแล้ว"] == "12,480", "accepted must exclude rejected")
    expect("1" in labels["คิวรอส่ง"], "a stuck queue must be visible")

    # --- a very long error --------------------------------------------------
    long_error = "connect ETIMEDOUT 192.168.1.10:3306 " * 12
    view = theme.sync_view({"syncPhase": "ERROR", "lastError": long_error}, now)
    expect(view.tone == "danger", "an error should be red")
    expect(long_error[:40] in view.headline, "the error text should survive into the headline")
    expect(not view.active, "a failed run must not leave the buttons disabled")

    # --- next scheduled run -------------------------------------------------
    text = theme.next_sync_text({"syncIntervalMinutes": 60}, {"lastSyncAt": fresh}, now)
    expect("น." in text, f"next run should be a clock time, got {text}")
    expect(
        theme.next_sync_text({"syncIntervalMinutes": 0, "dailyTimes": []}, {}, now)
        == "ไม่ได้ตั้งเวลาไว้",
        "no schedule should say so rather than showing a time",
    )
    daily = theme.next_sync_text({"syncIntervalMinutes": 0, "dailyTimes": ["08:00"]}, {}, now)
    expect("08:00" in daily, f"a daily time should be reported, got {daily}")

    # The scheduler staggers a nominal 08:00 to 08:00:27 so the district does
    # not arrive in one second. The screen must report the moment the agent
    # will actually run, not recompute the setting it was derived from.
    staggered = now.astimezone().replace(hour=8, minute=0, second=27, microsecond=0) + timedelta(
        days=1
    )
    published = theme.next_sync_text(
        {"syncIntervalMinutes": 0, "dailyTimes": ["08:00"]},
        {},
        now,
        status={"nextSyncAt": staggered.isoformat()},
    )
    expect("08:00:27" in published, f"nextSyncAt should win over the setting, got {published}")

    # An agent old enough not to publish the field must still say something.
    for stale_status in ({}, {"nextSyncAt": None}, {"nextSyncAt": "ไม่ใช่เวลา"}):
        legacy = theme.next_sync_text(
            {"syncIntervalMinutes": 60}, {"lastSyncAt": fresh}, now, status=stale_status
        )
        expect("น." in legacy, f"missing nextSyncAt should fall back, got {legacy}")

    # A published time that has already passed is not a future promise.
    passed = theme.next_sync_text(
        {"syncIntervalMinutes": 60},
        {"lastSyncAt": fresh},
        now,
        status={"nextSyncAt": (now - timedelta(minutes=5)).isoformat()},
    )
    expect(passed == "ถึงกำหนดแล้ว", f"a past nextSyncAt should say so, got {passed}")

    # --- Thai time on screen, UTC on disk -----------------------------------
    # The agent writes UTC and the screen reads Thai time. Everything below is
    # a moment; the two cases after it are not, and must survive untouched.
    expect(
        theme.thai_datetime("2026-09-08T06:00:00Z") == "08/09/2026 13:00:00",
        f"UTC should read as Thai time, got {theme.thai_datetime('2026-09-08T06:00:00Z')}",
    )
    # Crossing midnight: 18:30 UTC is the next day here.
    expect(
        theme.thai_datetime("2026-09-08T18:30:00Z") == "09/09/2026 01:30:00",
        f"evening UTC should roll to the next Thai day, got {theme.thai_datetime('2026-09-08T18:30:00Z')}",
    )
    # Already Thai: adding seven hours again would read 06:59:59 tomorrow.
    expect(
        theme.thai_datetime("2026-09-08T23:59:59+07:00") == "08/09/2026 23:59:59",
        f"an offset already in the value must be respected, got {theme.thai_datetime('2026-09-08T23:59:59+07:00')}",
    )
    expect(
        theme.thai_datetime("2026-09-08T06:00:00.123456Z") == "08/09/2026 13:00:00",
        "fractional seconds should not break the format",
    )
    expect(theme.thai_datetime(None) == "-", "a missing time shows a placeholder")
    expect(theme.thai_datetime("ไม่ใช่เวลา") == "-", "an unreadable time must not crash the window")
    expect(theme.clock("2026-09-08T06:35:30Z") == "13:35:30", "log times read in Thai time")

    # An instant is one instant however it is written: the age behind
    # "connected 5 seconds ago" must not move when the display zone does.
    utc_now = datetime(2026, 9, 8, 6, 0, 0, tzinfo=timezone.utc)
    expect(
        theme.age_seconds("2026-09-08T05:59:30Z", utc_now)
        == theme.age_seconds("2026-09-08T12:59:30+07:00", utc_now),
        "the same moment written two ways must give the same age",
    )

    # Service dates are days, not moments. 2026-08-08 is that day in the
    # hospital's records and must never shift to the 7th or the 9th.
    view = theme.sync_view({"rangeFrom": "2026-08-08", "rangeTo": "2026-08-08"}, now)
    expect("2026-08-08 ถึง 2026-08-08" in view.range_text, f"date range shifted: {view.range_text}")

    # A time the operator typed is a wall-clock time: 08:15 stays 08:15.
    daily_thai = theme.next_sync_text({"syncIntervalMinutes": 0, "dailyTimes": ["08:15"]}, {}, now)
    expect("08:15" in daily_thai, f"a daily time must not be shifted, got {daily_thai}")

    # --- paused by the centre ------------------------------------------------
    # Every honest description of this state using the existing cards was
    # wrong: not offline, not revoked, not broken. Told to stop, by a person,
    # for a reason.
    paused = {
        "syncControlState": "PAUSED",
        "pauseReason": "กำลังปรับช่วงวันที่จัดเก็บข้อมูล",
        "centralState": "CONNECTED",
        "jhcisState": "CONNECTED",
        "jhcisCheckedAt": fresh,
        "centralAckAt": fresh,
    }
    card = theme.sync_control_status(paused)
    expect(card is not None, "a centrally paused agent must say so on the overview")
    expect(card.text == "หยุดโดยผู้ดูแลระบบ", f"unexpected pause headline: {card.text}")
    expect("ปรับช่วงวันที่" in card.detail, f"the reason should be shown, got {card.detail}")
    expect(card.tone == "warn", "a deliberate pause is a warning, not an error")

    # The two things it must never say.
    for item in theme.system_status(paused, enrolled, True, None):
        expect(
            "เพิกถอน" not in item.text and "เพิกถอน" not in item.detail,
            f"a paused agent must never mention revoked credentials: {item}",
        )
        expect(
            item.key != "central" or "ออฟไลน์" not in item.text,
            f"a paused agent is still connected: {item}",
        )

    # And a running agent gets no pause card at all.
    expect(
        theme.sync_control_status({"syncControlState": "RUNNING"}) is None,
        "a running agent must not show a pause card",
    )
    expect(theme.paused_notice({"syncControlState": "RUNNING"}) is None, "no notice when running")

    notice = theme.paused_notice(paused)
    expect(notice is not None, "pressing sync while paused must explain why nothing happened")
    expect("ผู้ดูแลระบบส่วนกลาง" in notice, "the notice must say who can undo it")
    expect("ยังเชื่อมต่อ" in notice, "the notice must say the agent is not broken")

    # --- the worker watchdog ------------------------------------------------
    # Two failures need recovering and they look nothing alike from outside: a
    # worker that is alive and doing nothing, and a worker that has exited.
    fresh_tick = (now - timedelta(seconds=20)).isoformat()
    dead_tick = (now - timedelta(seconds=600)).isoformat()
    healthy = dict(
        should_run=True, now=now, first_seen=now - timedelta(hours=1),
        last_checked=now - timedelta(seconds=2), restarts=[],
    )

    # CASE 9: a healthy worker is never restarted.
    restart, why = theme.watchdog_decision(child_running=True, last_tick=fresh_tick, **healthy)
    expect(not restart, f"healthy worker must be left alone, got {why}")

    # CASE 10: alive but its rounds stopped.
    restart, why = theme.watchdog_decision(child_running=True, last_tick=dead_tick, **healthy)
    expect(restart, "a worker that stopped ticking should be restarted")
    expect("ไม่ตอบสนอง" in why, f"the reason should say what happened, got {why}")

    # CASE 26: a newborn worker is not judged by the dead one's last round.
    #
    # status.json outlives the process that wrote it. Seconds after the v1.1.7
    # install the file still held the previous worker's tick - 180.3 seconds
    # old - and the worker that had just been started was killed for it, one
    # second into its life. The grace was there; it only applied when the file
    # had no timestamp at all, which is never true on a machine that has run
    # before.
    just_born = dict(
        should_run=True, now=now, last_checked=now - timedelta(seconds=30), restarts=[],
    )
    previous_worker_tick = (now - timedelta(seconds=180, milliseconds=334)).isoformat()
    for age in (1, 5, 20, 60):
        restart, why = theme.watchdog_decision(
            child_running=True, last_tick=previous_worker_tick,
            first_seen=now - timedelta(seconds=age), **just_born,
        )
        expect(not restart, f"a worker {age}s old must not be killed for the previous one's tick, got {why}")

    # And the stale detection this must not weaken: a worker that reported, then
    # stopped, is still restarted - that is the whole reason the watchdog exists.
    restart, why = theme.watchdog_decision(
        child_running=True, last_tick=(now - timedelta(seconds=400)).isoformat(),
        first_seen=now - timedelta(hours=2), **just_born,
    )
    expect(restart, "a long-running worker whose own rounds stopped must still be restarted")

    # A worker that never reports at all is still restarted once its own grace
    # has run out, so a permanently mute worker cannot hide behind this.
    restart, why = theme.watchdog_decision(
        child_running=True, last_tick=None,
        first_seen=now - timedelta(seconds=theme.WATCHDOG_GRACE_SECONDS + 10), **just_born,
    )
    expect(restart, "a worker that never ticks must be restarted after its grace expires")

    # CASE 11: it exited. Nothing else watches for this - v1.1.2 assumed the
    # start path would, and no start path runs while the tray simply sits there.
    restart, why = theme.watchdog_decision(child_running=False, last_tick=dead_tick, **healthy)
    expect(restart, "a worker that exited must be started again")
    expect("หยุดไปเอง" in why, f"the reason should name the exit, got {why}")

    # CASE 25: intent wins. A tray that is closing, or an operator who stopped
    # the worker, must not have one handed back.
    restart, why = theme.watchdog_decision(
        child_running=False, last_tick=dead_tick, should_run=False, now=now,
        first_seen=None, last_checked=now - timedelta(seconds=2), restarts=[],
    )
    expect(not restart, f"a deliberate stop must be respected, got {why}")

    # CASE 14: waking from sleep looks exactly like a stall. It is not.
    restart, why = theme.watchdog_decision(
        child_running=True, last_tick=dead_tick, should_run=True, now=now,
        first_seen=now - timedelta(hours=1), last_checked=now - timedelta(minutes=30), restarts=[],
    )
    expect(not restart, f"a clock jump must not trigger a restart, got {why}")

    # CASE 13: bounded, and bounded per window rather than per lifetime.
    restart, _ = theme.watchdog_decision(
        child_running=False, last_tick=dead_tick, should_run=True, now=now,
        first_seen=None, last_checked=now - timedelta(seconds=2),
        restarts=[now - timedelta(seconds=30)],
    )
    expect(not restart, "a restart moments ago should be given time to take effect")

    recent_five = [now - timedelta(minutes=m) for m in (6, 8, 10, 12, 14)]
    restart, _ = theme.watchdog_decision(
        child_running=False, last_tick=dead_tick, should_run=True, now=now,
        first_seen=None, last_checked=now - timedelta(seconds=2), restarts=recent_five,
    )
    expect(not restart, "five restarts in minutes means restarting is not the answer")

    # ...but the same five spread over days must not strand the machine.
    old_five = [now - timedelta(days=d) for d in (1, 2, 3, 4, 5)]
    restart, _ = theme.watchdog_decision(
        child_running=False, last_tick=dead_tick, should_run=True, now=now,
        first_seen=None, last_checked=now - timedelta(seconds=2), restarts=old_five,
    )
    expect(restart, "an old restart history must not block recovery today")

    # A worker with no stamp - just started, or an older version - gets room.
    restart, _ = theme.watchdog_decision(
        child_running=True, last_tick=None, should_run=True, now=now,
        first_seen=now - timedelta(seconds=30), last_checked=now - timedelta(seconds=2), restarts=[],
    )
    expect(not restart, "a worker that has only just started must not be restarted")
    restart, _ = theme.watchdog_decision(
        child_running=True, last_tick=None, should_run=True, now=now,
        first_seen=now - timedelta(minutes=30), last_checked=now - timedelta(seconds=2), restarts=[],
    )
    expect(restart, "a worker that never reports a tick is not doing its rounds")

    # The threshold has to be well clear of the heartbeat, or an ordinary slow
    # moment becomes a restart.
    expect(
        theme.WATCHDOG_STALE_SECONDS >= theme.STALE_AFTER_SECONDS,
        "the watchdog must be slower to act than the web is to call an agent offline",
    )
    expect(
        theme.WATCHDOG_RESTART_WINDOW_SECONDS > theme.WATCHDOG_COOLDOWN_SECONDS,
        "the restart window must be longer than the cooldown, or the cap never applies",
    )

    # --- one failed read must not kill a healthy worker ----------------------
    # Production 05957, 2026-09-11 04:38:41Z: the worker had written a fresh
    # tick three seconds earlier, the tray's read of status.json failed once
    # (the file is replaced by rename every thirty seconds), read_json turned
    # that into {}, the missing stamp was read as "never heard", the grace
    # from first_seen had long expired, and a healthy worker was restarted.
    steady = dict(
        should_run=True, now=now, first_seen=now - timedelta(hours=1),
        last_checked=now - timedelta(seconds=30), restarts=[],
    )
    good = theme.parse_iso((now - timedelta(seconds=25)).isoformat())

    # W1: a healthy worker with a valid recent tick is left alone.
    restart, why = theme.watchdog_decision(child_running=True, last_tick=good, **steady)
    expect(not restart, f"W1 healthy worker must not be restarted, got {why}")

    # W2: one read exception -> the bridge yields {} -> no stamp this round.
    # Carried forward, the last good stamp still stands and no restart happens.
    retained = theme.remember_tick(good, {}.get("lastWorkerTickAt"))
    expect(retained == good, "W2/W4 a failed read must keep the last known good tick")
    restart, why = theme.watchdog_decision(child_running=True, last_tick=retained, **steady)
    expect(not restart, f"W2 one failed status read must never restart a worker, got {why}")

    # W3: a malformed or partial read - wrong type, garbage, empty string.
    for junk in (None, "", "not-a-date", 12345, {"nested": True}, "2026-09-11T"):
        kept = theme.remember_tick(good, junk)
        expect(kept == good, f"W3 malformed tick {junk!r} must not replace the last good one")
        restart, why = theme.watchdog_decision(child_running=True, last_tick=kept, **steady)
        expect(not restart, f"W3 malformed read {junk!r} must not restart, got {why}")

    # W4: the retained stamp is exactly the earlier valid one, not now, not a
    # fresh invention - so a genuinely silent worker still ages out (W6).
    expect(theme.remember_tick(None, None) is None, "W4 nothing retained from nothing")
    newer = theme.parse_iso((now - timedelta(seconds=5)).isoformat())
    expect(theme.remember_tick(good, newer.isoformat()) == newer, "W4 a valid newer tick replaces the old one")

    # W5: repeated failures with NO prior valid tick respect the first-seen grace:
    # inside it, no restart; once it runs out, the worker that truly never spoke
    # is restarted (W7). Same rule as before - the fix must not weaken it.
    none_yet = None
    for _ in range(5):
        none_yet = theme.remember_tick(none_yet, {}.get("lastWorkerTickAt"))
    expect(none_yet is None, "W5 repeated failures without any valid tick retain nothing")
    restart, why = theme.watchdog_decision(
        child_running=True, last_tick=none_yet, should_run=True, now=now,
        first_seen=now - timedelta(seconds=theme.WATCHDOG_GRACE_SECONDS - 30),
        last_checked=now - timedelta(seconds=30), restarts=[],
    )
    expect(not restart, f"W5 inside the grace a never-heard worker is given room, got {why}")
    restart, why = theme.watchdog_decision(
        child_running=True, last_tick=none_yet, should_run=True, now=now,
        first_seen=now - timedelta(seconds=theme.WATCHDOG_GRACE_SECONDS + 30),
        last_checked=now - timedelta(seconds=30), restarts=[],
    )
    expect(restart and "ไม่รายงานจังหวะ" in why, f"W7 a worker that never ticks is still restarted after grace, got {why}")

    # W6: a retained stamp keeps ageing. A worker that reported and then went
    # silent is still caught by the stale threshold, failed reads or not.
    old = theme.parse_iso((now - timedelta(seconds=theme.WATCHDOG_STALE_SECONDS + 60)).isoformat())
    still_old = theme.remember_tick(old, {}.get("lastWorkerTickAt"))
    restart, why = theme.watchdog_decision(child_running=True, last_tick=still_old, **steady)
    expect(restart and "ไม่ตอบสนอง" in why, f"W6 a genuinely stale worker must still be restarted, got {why}")

    # W8: recovery. Failed read, then the next round reads a valid newer tick:
    # the newer one takes over and nothing was restarted along the way.
    after_failure = theme.remember_tick(good, {}.get("lastWorkerTickAt"))
    recovered = theme.remember_tick(after_failure, (now - timedelta(seconds=3)).isoformat())
    expect(recovered > good, "W8 a valid tick after a failed read replaces the retained one")
    restart, why = theme.watchdog_decision(child_running=True, last_tick=recovered, **steady)
    expect(not restart, f"W8 recovery must not involve a restart, got {why}")

    # W2 again, at the file level: simulate the rename race the worker's
    # temp+rename write creates, and prove the tray's reader plus the retained
    # stamp survive every phase of it. read_json is the real bridge function.
    import tempfile
    read_json = load_app().read_json
    with tempfile.TemporaryDirectory() as tmp:
        status_path = Path(tmp) / "status.json"
        # Phase 1: a valid file.
        status_path.write_text(json.dumps({"lastWorkerTickAt": good.isoformat()}), encoding="utf-8")
        seen = theme.remember_tick(None, read_json(status_path).get("lastWorkerTickAt"))
        expect(seen == good, "race: a valid file is read")
        # Phase 2: the moment between the old file going away and the new one
        # arriving - nothing to read.
        status_path.unlink()
        seen = theme.remember_tick(seen, read_json(status_path).get("lastWorkerTickAt"))
        expect(seen == good, "race: a missing file keeps the last good tick")
        restart, why = theme.watchdog_decision(child_running=True, last_tick=seen, **steady)
        expect(not restart, f"race: a missing file must not restart, got {why}")
        # Phase 3: a half-written temp file that was mistaken for the target.
        status_path.write_text('{"lastWorkerTickAt": "2026-09-11T04:38', encoding="utf-8")
        seen = theme.remember_tick(seen, read_json(status_path).get("lastWorkerTickAt"))
        expect(seen == good, "race: a truncated file keeps the last good tick")
        restart, why = theme.watchdog_decision(child_running=True, last_tick=seen, **steady)
        expect(not restart, f"race: a truncated file must not restart, got {why}")
        # Phase 4: the rename lands; the new tick is read and takes over.
        status_path.write_text(json.dumps({"lastWorkerTickAt": (now - timedelta(seconds=2)).isoformat()}), encoding="utf-8")
        seen = theme.remember_tick(seen, read_json(status_path).get("lastWorkerTickAt"))
        expect(seen > good, "race: the renamed file's tick replaces the retained one")

    # W9/W10: ownership is unchanged by this fix. The tray restarts only the
    # child it holds a handle to; nothing here matches processes by name.
    gui_source = (HERE / "sdc_agent_gui.py").read_text(encoding="utf-8")
    body = re.sub(r"#.*", "", gui_source)
    expect("taskkill" not in body, "W9 the tray must never taskkill")
    expect("/IM" not in body, "W9 the tray must never match by image name")
    expect("self.background.terminate()" in gui_source, "W9 restart goes through the owned child handle")
    expect("_worker_last_tick = theme.remember_tick(" in gui_source, "the tray carries the last good tick forward")
    expect("self._worker_last_tick = None" in gui_source, "the retained tick is dropped with the worker it belonged to")

    # --- tokens are a system, not a pile of numbers -------------------------
    expect(sorted(theme.SPACE.values()) == [4, 8, 12, 16, 24, 32], "spacing scale changed")
    expect(theme.WINDOW_MIN[0] <= theme.WINDOW_DEFAULT[0], "default window smaller than minimum")
    expect(theme.WINDOW_MIN[0] <= 720, "minimum window must exercise the stacked layout")
    expect(set(theme.TONE_COLOURS) == {"ok", "warn", "danger", "muted"}, "tone set changed")

    return failures


def check_status_card_rendering(app) -> list[str]:
    """The real refresh contract, exercised without opening a desktop window."""
    failures: list[str] = []

    def expect(condition: bool, message: str) -> None:
        if not condition:
            failures.append(message)

    class FakeWidget:
        def __init__(self, visible: bool = True) -> None:
            self.visible = visible
            self.options: dict[str, object] = {}
            self.grid_calls = 0

        def configure(self, **options) -> None:
            self.options.update(options)

        def grid(self) -> None:
            self.visible = True
            self.grid_calls += 1

        def grid_remove(self) -> None:
            self.visible = False

    def card(optional: bool = False) -> dict[str, FakeWidget]:
        return {
            "card": FakeWidget(visible=not optional),
            "optional": optional,
            "dot": FakeWidget(),
            "name": FakeWidget(),
            "value": FakeWidget(),
            "detail": FakeWidget(),
        }

    cards = {
        "jhcis": card(),
        "central": card(),
        "worker": card(),
        "control": card(optional=True),
    }
    original_ids = {key: id(value["card"]) for key, value in cards.items()}
    render = getattr(app, "render_status_items", None)
    expect(callable(render), "status cards need one safe renderer for optional control items")
    if not callable(render):
        return failures

    enrolled = {"facilityCode": "RPST-05957", "facilityName": "test", "expectedPcucode": "05957"}

    def refresh(status: dict[str, object]) -> None:
        items = app.theme.system_status(status, enrolled, True, None)
        render(cards, items)

    # 1/5/6. Startup RUNNING, missing optional state and an empty/loading file.
    for status in ({"syncControlState": "RUNNING"}, {}, {"centralState": "UNKNOWN"}):
        refresh(status)
        expect(not cards["control"]["card"].visible, "control card must stay hidden without PAUSED")

    # 2/8. PAUSED is a normal fourth card, not a KeyError.
    refresh({"syncControlState": "PAUSED", "pauseReason": "operator pause"})
    expect(cards["control"]["card"].visible, "PAUSED must render the control card")
    expect(cards["control"]["value"].options.get("text") == "หยุดโดยผู้ดูแลระบบ", "control card text missing")

    # 3/4. Repeated RUNNING -> PAUSED -> RUNNING reuses widgets and clears the optional card.
    refresh({"syncControlState": "RUNNING"})
    refresh({"syncControlState": "PAUSED"})
    refresh({"syncControlState": "RUNNING"})
    expect(not cards["control"]["card"].visible, "control card must hide after returning to RUNNING")
    expect({key: id(value["card"]) for key, value in cards.items()} == original_ids, "refresh must not leak widgets")

    # 7. Central unavailable still renders the existing cards and keeps polling safely.
    refresh({"centralState": "NETWORK_ERROR", "syncControlState": "RUNNING"})
    expect(cards["central"]["value"].options.get("text") == "ติดต่อไม่ได้", "offline Central status changed")

    # 9. A future optional card is ignored instead of taking down the whole GUI.
    future = app.theme.StatusItem("future", "Future", "muted", "unknown", "optional")
    render(cards, app.theme.system_status({}, enrolled, True, None) + [future])
    expect(len(cards) == 4, "unknown optional card must not create or replace widgets")

    # 10. The original three cards still use their existing view-model labels.
    refresh({})
    expect(cards["jhcis"]["name"].options.get("text") == "JHCIS", "JHCIS card changed")
    expect(cards["central"]["name"].options.get("text") == "ศูนย์กลาง", "Central card changed")
    expect(cards["worker"]["name"].options.get("text") == "ตัวทำงานเบื้องหลัง", "worker card changed")
    return failures


def main() -> int:
    # Windows consoles default to cp874 here, which cannot print Thai output.
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass

    app = load_app()
    bridge = app.AgentBridge()

    print("app dir      :", app.app_dir())
    print("data dir     :", app.data_dir())
    print("tray support :", app.TRAY_AVAILABLE)
    print("agent command:", " ".join(bridge._command(["status"])))

    credential = bridge.credential()
    print(
        "enrolled     :",
        f"{credential.get('facilityCode')} / {credential.get('facilityName')}"
        if credential
        else "ยังไม่ได้ลงทะเบียน",
    )
    print("settings     :", json.dumps(bridge.settings(), ensure_ascii=False))
    print("state        :", json.dumps(bridge.state(), ensure_ascii=False))
    print("status       :", json.dumps(bridge.status(), ensure_ascii=False)[:200])
    print("queue        :", bridge.queue_depth())

    # The screen and the agent must land in one folder. An agent upgraded from
    # an old release can still have {app}\.env saying AGENT_DATA_DIR=./data,
    # which the agent would resolve against cwd={app}; passing the resolved
    # folder to the child settles it before dotenv ever reads that file.
    child_env = bridge._environment()
    same = child_env.get("AGENT_DATA_DIR") == str(app.data_dir())
    print("child env    :", child_env.get("AGENT_DATA_DIR"), "· ตรงกับหน้าจอ:", same)
    if not same:
        print("   ! หน้าจอกับ agent จะใช้คนละโฟลเดอร์")
        return 1
    # Only that one variable is decided here; everything else the machine set
    # is passed through, so a custom PATH or proxy still reaches the agent.
    leaked = [key for key in os.environ if key not in child_env]
    if leaked:
        print("   ! ตัวแปรสภาพแวดล้อมหายไป:", leaked)
        return 1

    # The JHCIS target has to be readable and writable from the tray: a รพ.สต.
    # that moves its server, or an agent pointed at another LAN, is changed
    # from this screen and nowhere else.
    jhcis = bridge.jhcis_settings()
    print("jhcis        :", json.dumps(jhcis, ensure_ascii=False) or "อ่านไม่ได้")
    if jhcis:
        # Rewrites the same values, which also proves the file is writable and
        # that leaving the password out keeps the stored one.
        echo = bridge.save_jhcis(
            {
                "host": jhcis["host"],
                "port": jhcis["port"],
                "database": jhcis["database"],
                "user": jhcis["user"],
            }
        )
        after = bridge.jhcis_settings()
        kept = after.get("hasPassword") == jhcis.get("hasPassword")
        print("jhcis save   :", echo.ok, "· รหัสผ่านเดิมยังอยู่:", kept)
        if not (echo.ok and kept):
            return 1

    # The version has to reach the screen, and it comes from the agent rather
    # than a constant in the GUI so the two cannot drift apart.
    version = bridge.agent_version()
    print("version      :", version or "อ่านไม่ได้")
    if not version:
        return 1

    # theme.py has to repeat STALE_AFTER_SECONDS because Python cannot import
    # the TypeScript the rest of the system reads it from. A comment saying
    # "must match" is not a check, so this is: the two disagreeing would have
    # the tray and the website calling the same agent by different names.
    shared = (HERE / ".." / ".." / "src" / "lib" / "shared" / "agent-status.ts").resolve()
    declared = re.search(
        r"STALE_AFTER_SECONDS\s*=\s*(\d+)", shared.read_text(encoding="utf-8")
    )
    print(
        "stale seconds:",
        f"{app.theme.STALE_AFTER_SECONDS} (agent-status.ts: {declared.group(1) if declared else '?'})",
    )
    if not declared or int(declared.group(1)) != app.theme.STALE_AFTER_SECONDS:
        print("   ! theme.py ไม่ตรงกับ src/lib/shared/agent-status.ts")
        return 1

    # The address the operator types has to reach the agent. It used to be
    # written into {app}\.env, which a staff account cannot write, so the error
    # was swallowed and enrolment quietly used the old address instead.
    args = bridge.enroll_command("synthetic-token", "https://example.test")
    expected = ["enroll", "--token", "synthetic-token", "--url", "https://example.test"]
    # Printed as a shape, not a value: a real token must never reach a log.
    print("enroll args  :", ["<token>" if a == "synthetic-token" else a for a in args])
    if args != expected:
        print("   ! enroll ไม่ได้ส่ง --url ที่ผู้ใช้กรอก")
        return 1
    # No address means nothing to enrol against, so no --url is invented.
    if bridge.enroll_command("synthetic-token", "") != ["enroll", "--token", "synthetic-token"]:
        print("   ! ที่อยู่ว่างไม่ควรสร้าง --url")
        return 1

    # Every state the window can be in, checked without opening one.
    failures = check(app.theme) + check_status_card_rendering(app)
    print("สถานะหน้าจอที่ตรวจ :", "ผ่านทั้งหมด" if not failures else f"ไม่ผ่าน {len(failures)} ข้อ")
    for failure in failures:
        print("   !", failure)
    if failures:
        return 1

    result = bridge.run(["status"], timeout=300)
    print("`agent status` ok:", result.ok)
    for line in result.output.strip().splitlines()[:12]:
        print("   ", line)
    if not result.ok:
        return 1

    outcome = check_worker_survives_its_own_output(app)
    return outcome or check_installer_shutdown_is_ownership_aware()


def check_worker_survives_its_own_output(app) -> int:
    """
    A worker must not be stopped by how much it printed.

    This is a regression test for a defect that ran on the canary for eleven
    hours. The tray started the worker with stdout=PIPE and read none of it.
    An unread pipe on Windows holds about 4 KB, and Node writes to a pipe
    synchronously, so the worker parked in a kernel wait forever: no timers, no
    heartbeat, no CPU, process still alive. The watchdog then killed a healthy
    worker every five minutes, around the clock. Measured on that machine, the
    child blocked after 3,900 bytes; a normal cycle printed 592 and lived,
    while the historical repair printed 4,038 and did not.

    So the test drives the tray's real spawn path - start_background, the same
    _popen, the same console file - with a child that prints far more than any
    real run would, and requires it to finish. The control run afterwards uses
    the old unread-pipe shape and must NOT finish, because a test that passes
    either way would not have caught this.
    """
    import shutil as _shutil
    import subprocess as _subprocess
    import tempfile
    import time as _time

    # ~6 MB, deliberately past the 4 MB ceiling: enough to force several
    # rotations and prove the oldest generation is actually deleted rather
    # than merely renamed for ever.
    LINES = 60_000
    WIDTH = 100

    node = None
    bundled = app.app_dir() / "runtime" / "node.exe"
    if bundled.exists():
        node = str(bundled)
    else:
        node = _shutil.which("node")
    if not node:
        print("worker output  : ข้าม (ไม่พบ node)")
        return 0

    work = Path(tempfile.mkdtemp(prefix="sdc-spew-"))
    progress = work / "progress.txt"
    spew = work / "spew.js"
    spew.write_text(
        "\n".join(
            [
                "const fs = require('node:fs');",
                f"const line = 'x'.repeat({WIDTH - 8});",
                f"for (let i = 0; i < {LINES}; i++) {{",
                "  console.log(`${String(i).padStart(6, '0')} ${line}`);",
                "  if (i % 10 === 0) console.error(`${i} stderr`);",
                "  if (i % 1000 === 0) fs.writeFileSync(process.argv[2], String(i));",
                "}",
                "fs.writeFileSync(process.argv[2], 'done');",
            ]
        ),
        encoding="utf-8",
    )

    # Isolated data folder: this test writes megabytes, and it must not land in
    # the ProgramData folder a real clinic's queue and credential live in.
    previous = os.environ.get("AGENT_DATA_DIR")
    os.environ["AGENT_DATA_DIR"] = str(work)

    bridge = app.AgentBridge()
    # The real spawn path, pointed at a child that prints instead of syncing.
    bridge._command = lambda args: [node, str(spew), str(progress)]  # noqa: SLF001

    started = _time.time()
    error = bridge.start_background()
    if error:
        print("worker output  :   !", error)
        return 1
    child = bridge.background
    while _time.time() - started < 120 and child.poll() is None:
        _time.sleep(0.25)
    elapsed = _time.time() - started
    finished = child.poll()
    reached = progress.read_text(encoding="utf-8") if progress.exists() else "(never wrote)"
    pump = bridge.console
    drained = pump.written if pump else 0
    rotations = pump.rotations if pump else 0
    discarding = pump.discarding if pump else True
    bridge.stop_background()

    console = bridge.worker_console_log()
    folder = console.parent
    kept = sorted(p for p in folder.glob(console.name + "*"))
    total = sum(p.stat().st_size for p in kept)
    ceiling = app.CONSOLE_MAX_BYTES * (app.CONSOLE_GENERATIONS + 1)

    print(f"worker output  : {LINES} บรรทัด (~{LINES * WIDTH // 1024} KB) ใน {elapsed:.1f}s")
    print(f"                 exit={finished} progress={reached} drained={drained} bytes")
    print(f"                 rotations={rotations} files={len(kept)} on disk={total} bytes")
    print(f"                 ceiling={ceiling} bytes ({app.CONSOLE_MAX_BYTES} x {app.CONSOLE_GENERATIONS} + live)")
    if finished is None:
        print("   ! ตัวทำงานค้างเพราะ output ของตัวเอง (pipe deadlock กลับมาแล้ว)")
        return 1
    if reached != "done":
        print(f"   ! ตัวทำงานหยุดกลางทางที่ {reached}")
        return 1
    if discarding:
        print("   ! เขียนไฟล์ console ไม่ได้ (ยังระบายท่อต่อ แต่หลักฐานหาย)")
        return 1
    if drained < LINES * WIDTH:
        print(f"   ! ระบายท่อได้ไม่ครบ ({drained} bytes)")
        return 1
    # The whole point of the bound: this run printed about 2 MB into a 1 MB
    # file, so it must have rotated, and what is left on disk must fit.
    if rotations < app.CONSOLE_GENERATIONS + 1:
        print(f"   ! หมุนไฟล์แค่ {rotations} ครั้ง ยังไม่ได้พิสูจน์ว่าไฟล์เก่าถูกลบ")
        return 1
    if total > ceiling:
        print(f"   ! ใช้พื้นที่เกินเพดาน ({total} > {ceiling})")
        return 1
    if len(kept) > app.CONSOLE_GENERATIONS + 1:
        print(f"   ! เก็บไฟล์เก่าไว้มากเกินไป ({len(kept)} ไฟล์)")
        return 1

    # The control: the shape this defect had. It must still deadlock, or this
    # test proves nothing.
    control = _subprocess.Popen(
        [node, str(spew), str(work / "control.txt")],
        stdout=_subprocess.PIPE,
        stderr=_subprocess.STDOUT,
        creationflags=_subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0,
    )
    _time.sleep(6)
    blocked = control.poll() is None
    control.kill()
    print("                 control (unread pipe) blocked:", blocked)

    if previous is None:
        os.environ.pop("AGENT_DATA_DIR", None)
    else:
        os.environ["AGENT_DATA_DIR"] = previous

    if not blocked:
        print("   ! การทดสอบนี้ไม่ได้พิสูจน์อะไร เพราะ pipe ที่ไม่มีคนอ่านก็ไม่ค้าง")
        return 1
    return 0


def check_installer_shutdown_is_ownership_aware() -> int:
    """
    The installer must close its own Agent, and only its own.

    v1.1.7 needed a person twice: the "please close all instances" dialog, and
    then an orphan worker still holding runtime\node.exe. Neither is
    acceptable for the SYSTEM auto-update path, where nobody is at the machine
    at four in the morning - one dialog stops the whole district's upgrade.

    Read from the shipped files rather than described in prose, because the two
    settings that caused the dialog are one line each and easy to reintroduce.
    """
    iss_raw = (HERE.parent / "installer" / "sdc-agent.iss").read_text(encoding="utf-8")
    ps_raw = (HERE.parent / "installer" / "stop-owned-agent.ps1").read_text(encoding="utf-8")

    # Scan the code, not the prose. Both files explain at length why taskkill
    # and image-name matching are forbidden, and a check that fails on the
    # comment describing the rule would be a check nobody could satisfy.
    def strip_comments(text: str, *markers: str) -> str:
        out = []
        for line in text.splitlines():
            body = line
            for marker in markers:
                # Inno's ; comments and Pascal's // both start a line here;
                # PowerShell's # likewise. None of them appear mid-statement
                # in these two files.
                stripped = body.lstrip()
                if stripped.startswith(marker):
                    body = ""
                    break
            if body.strip():
                out.append(body)
        return "\n".join(out)

    iss = strip_comments(iss_raw, ";", "//")
    ps = strip_comments(ps_raw, "#")
    failures: list[str] = []

    def expect(condition: bool, message: str) -> None:
        if not condition:
            failures.append(message)

    # AppMutex makes Inno check before [Code] runs, so the dialog appears and
    # our shutdown never gets a chance. It must not come back.
    expect(
        not re.search(r"^\s*AppMutex\s*=", iss, re.M),
        "AppMutex must not be declared - it shows the close-all-instances dialog "
        "before any of our code can close the agent",
    )
    # CloseApplications=yes adds Inno's own file-in-use dialog on top.
    expect(
        re.search(r"^\s*CloseApplications\s*=\s*no\s*$", iss, re.M) is not None,
        "CloseApplications must be no - the installer closes its own agent by ownership",
    )
    # Never by process name.
    expect(
        "/IM " not in iss,
        "the installer must not match processes by image name",
    )
    expect("taskkill" not in ps.lower(), "the shutdown script must not use taskkill")
    expect("/IM" not in ps, "the shutdown script must not match by image name")

    # Ownership evidence, graceful-first, bounded, then forced.
    expect("ExecutablePath.StartsWith" in ps, "ownership must be established by executable path")
    expect("worker.lock" in ps, "worker.lock must be used to catch an orphaned worker")
    expect("dataDir" in ps, "the worker.lock dataDir must be cross-checked")
    expect("CloseMainWindow" in ps, "a graceful close must be attempted first")
    expect("TimeoutSec" in ps, "the wait for a graceful exit must be bounded")
    expect("Stop-Process -Id" in ps, "force must target a specific PID, never a name")
    expect(
        "ExtractTemporaryFile('stop-owned-agent.ps1')" in iss,
        "the installer must extract and run the ownership-aware shutdown script",
    )

    print("installer close :", "ownership-aware" if not failures else f"ไม่ผ่าน {len(failures)} ข้อ")
    for failure in failures:
        print("   !", failure)
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
