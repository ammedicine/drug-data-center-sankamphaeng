"""
Design tokens and the status-to-screen mapping for the Agent window.

Two things live here, and they are together on purpose.

The tokens answer the widgets that were each sized by hand: one spacing scale,
one type scale, one palette. Nothing in the window should invent a padding of
13 or a font size of 14.5.

The mapping functions turn the Agent's status.json into exactly what the screen
shows - label, tone, detail line, progress, counters. They are pure: dict in,
dataclass out, no widgets, and no clock beyond the `now` handed to them. That
is what lets smoke_test.py check every awkward state - not enrolled, Central
down, JHCIS down, a half-finished sync, rejected rows, a long error - on a
machine with no desktop at all, which is where this program is usually built.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from typing import Any

# --------------------------------------------------------------------- spacing

#: One scale, used everywhere. Anything not on it is a mistake.
SPACE = {"xs": 4, "sm": 8, "md": 12, "lg": 16, "xl": 24, "xxl": 32}

RADIUS = {"sm": 8, "md": 12, "lg": 14}

# ------------------------------------------------------------------ type scale

#: Sizes only. Weights are chosen at the call site because CustomTkinter builds
#: fonts lazily and a shared CTkFont cannot exist before the root window does.
TYPE = {
    "display": 19,
    "title": 25,
    "section": 16,
    "body": 14,
    "caption": 11,
    "metric": 23,
}

# ---------------------------------------------------------------------- colour

BRAND = "#0d827c"
BRAND_HOVER = "#0a6a61"
BRAND_SOFT = "#e6f5f3"

INK = "#111c30"
INK_SOFT = "#45576b"
MUTED = "#64748b"

SURFACE = "#ffffff"
CANVAS = "#f2f5fa"
SIDEBAR = "#10343d"
SIDEBAR_TEXT = "#cfe3e6"
LINE = "#dfe6ed"
INPUT = "#f9fbfd"
HEADER = "#fafcff"
AMBER = "#e07e18"
STATUS_SURFACE = "#e7f2ec"
VERSION_SURFACE = "#e9eef5"

OK = "#157f4b"
WARN = "#97650a"
DANGER = "#b3261e"

#: The four tones a status can take: green healthy, amber stale or retrying,
#: red broken, grey unknown or not configured.
TONE_COLOURS = {"ok": OK, "warn": WARN, "danger": DANGER, "muted": MUTED}

# ------------------------------------------------------------------ dimensions

WINDOW_DEFAULT = (1200, 760)
#: At the minimum size, the workspace stacks cards and scrolls independently.
WINDOW_MIN = (680, 480)
SIDEBAR_WIDTH = 200
BUTTON_HEIGHT = 34
SECTION_GAP = 12
CONTENT_WIDTH = 1080
PAGE_WIDTHS = {"connection": 940, "settings": 900}
INPUT_WIDTH = 320
LABEL_WIDTH = 150


def content_width(page: str, available: int, scale: float) -> int:
    """Clamp the page to its logical maximum at the current Windows scale."""
    return min(available, round(PAGE_WIDTHS.get(page, CONTENT_WIDTH) * scale))

#: Must match STALE_AFTER_SECONDS in src/lib/shared/agent-status.ts. A link
#: whose last acknowledgement is older than this is shown as stale, never as
#: connected - the same rule the server applies, so the two screens agree.
STALE_AFTER_SECONDS = 90

# ------------------------------------------------------------------- watchdog

#: How long the worker may go without stamping a tick before the tray restarts
#: it. Several times the 30-second heartbeat, so an ordinary slow moment - a
#: long extraction page, a busy PC - is never mistaken for a stall.
WATCHDOG_STALE_SECONDS = 180

#: Room for a worker that has only just started, or one from a version that
#: does not stamp ticks at all. Restarting either would be wrong.
WATCHDOG_GRACE_SECONDS = 240

#: A gap this large between two checks means the machine was asleep, not that
#: the worker stopped. The wall clock jumped; nothing was wrong.
WATCHDOG_SLEEP_JUMP_SECONDS = 120

#: Quiet period after a restart, so a worker that fails on startup is not
#: restarted every two seconds.
WATCHDOG_COOLDOWN_SECONDS = 300

#: After this many inside the window below, restarting is plainly not the
#: answer and the operator is better served by the message on screen.
WATCHDOG_MAX_RESTARTS = 5

#: The allowance is per half hour, not per lifetime. Five restarts in thirty
#: minutes is a problem restarting will not solve; five over a week is a
#: machine that recovered five times, and refusing the sixth would strand it.
WATCHDOG_RESTART_WINDOW_SECONDS = 1800


def watchdog_decision(
    *,
    child_running: bool,
    should_run: bool,
    last_tick: Any,
    now: datetime,
    first_seen: datetime | None,
    last_checked: datetime | None,
    restarts: list[datetime],
) -> tuple[bool, str]:
    """
    Whether the tray should restart the worker it started, and why.

    Two states need recovering and they used to be treated as one. A worker
    that is alive but has stopped doing its rounds was handled; a worker that
    exited was not - the answer was "the start path will deal with it", and no
    start path runs while the tray is simply sitting there. A รพ.สต. stayed
    offline until somebody thought to close and reopen the program.

    `should_run` is what stops recovery fighting intent: a tray that is closing,
    an installer stopping the worker to replace it, or an operator who turned
    syncing off must not have a worker handed back to them.

    `restarts` is the times of recent restarts, not a lifetime count. Five
    attempts in half an hour means something a restart cannot fix; five over a
    week is a machine that recovered five times, and refusing the sixth would
    strand it.

    Pure, so every awkward case can be checked without a window or a real
    stalled process. Returns (restart?, reason) - the reason is for the
    operator, because a restart should never be something that just silently
    happened.
    """
    if not should_run:
        return False, "ไม่ได้ตั้งให้ทำงานอยู่"

    # A gap between checks this large means the machine was asleep. The wall
    # clock jumped; nothing stalled. Wait for an ordinary round before judging.
    if last_checked is not None and (now - last_checked).total_seconds() > WATCHDOG_SLEEP_JUMP_SECONDS:
        return False, "เครื่องเพิ่งกลับจากสถานะพัก"

    recent = [t for t in restarts if (now - t).total_seconds() <= WATCHDOG_RESTART_WINDOW_SECONDS]
    if recent:
        newest = max(recent)
        if (now - newest).total_seconds() < WATCHDOG_COOLDOWN_SECONDS:
            return False, "เพิ่งเริ่มใหม่ไป รอสักครู่"
    if len(recent) >= WATCHDOG_MAX_RESTARTS:
        return False, "เริ่มใหม่หลายครั้งแล้วยังไม่ดีขึ้น"

    if not child_running:
        # It exited. Nothing else is watching for that, and the machine is
        # offline until something starts it again.
        return True, "ตัวทำงานเบื้องหลังหยุดไปเอง"

    # Either a stamp the caller has already carried forward (see remember_tick)
    # or the raw value from the file. A datetime is trusted as-is so a transient
    # read failure this round cannot turn a known tick back into "none".
    stamp = last_tick if isinstance(last_tick, datetime) else parse_iso(last_tick)
    # A stamp older than this worker was written by the one before it.
    #
    # status.json outlives the process that wrote it, so after any restart -
    # an upgrade, a crash, a watchdog kill - the file still names the dead
    # worker's last round. Judging a newborn by it kills it before it has had
    # any chance to tick. Production did exactly that seconds after the v1.1.7
    # install: a stamp 180.3 seconds old, a worker one second into its life,
    # and a restart it had done nothing to deserve.
    #
    # The grace belongs to the current worker, not to whether the file happens
    # to contain a timestamp. Once this worker has reported once, its stamp is
    # newer than its own start and ordinary stale detection resumes untouched.
    unheard = stamp is None or (first_seen is not None and stamp < first_seen)
    if unheard:
        # Nothing from THIS worker yet: either brand new, or an older worker
        # that never reports one. Both deserve room rather than a restart.
        #
        # This branch is only reachable with positive evidence: no valid tick
        # has ever been retained for this worker. A round on which the file
        # merely could not be read never lands here, because the caller keeps
        # the last good stamp and passes that instead of nothing.
        started = first_seen or now
        if (now - started).total_seconds() < WATCHDOG_GRACE_SECONDS:
            return False, "เพิ่งเริ่มทำงาน"
        return True, "ตัวทำงานเบื้องหลังไม่รายงานจังหวะการทำงาน"

    age = (now - stamp).total_seconds()
    if age < WATCHDOG_STALE_SECONDS:
        return False, "ทำงานปกติ"
    return True, f"ตัวทำงานเบื้องหลังไม่ตอบสนอง ({int(age)} วินาที)"


# ----------------------------------------------------------------- view models


@dataclass
class StatusItem:
    """One of the three system status cards."""

    key: str
    label: str
    tone: str  # ok | warn | danger | muted
    text: str
    detail: str


@dataclass
class SyncView:
    """Everything the current-sync card shows."""

    headline: str
    tone: str
    range_text: str
    progress: float  # 0..1
    percent_text: str
    counters: list[tuple[str, str]] = field(default_factory=list)
    started_text: str = "-"
    elapsed_text: str = "-"
    #: True while a run is under way, so actions that would start a second one
    #: can be disabled with a reason the operator can read.
    active: bool = False
    busy_reason: str = ""


# ---------------------------------------------------------------- time helpers


#: Every moment shown on this screen is shown in Thai time.
#:
#: Fixed rather than taken from the machine: Thailand has no daylight saving,
#: so +07:00 is always right, and a รพ.สต. PC with its clock set to the wrong
#: region would otherwise put the whole window seven hours out without anything
#: on screen admitting it. What is stored never changes - the agent and the
#: server keep talking in UTC, and this is only how it is read out.
THAI_TZ = timezone(timedelta(hours=7))


def remember_tick(previous: datetime | None, observed: Any) -> datetime | None:
    """
    The last tick this tray has actually seen from the worker, carried forward.

    status.json is replaced by rename every thirty seconds, and a read that
    lands during the replace can fail. The bridge turns any failure into an
    empty dict, so for one round the file appears to have no tick at all - and
    the watchdog used to read that as "this worker has never reported", which
    after the grace window is a restart. Production 05957 lost a healthy worker
    that way on 2026-09-11, three seconds after it had written a fresh tick.

    A failed or malformed read therefore means "unknown": whatever was last
    known stays known. Only a valid stamp replaces it. The watchdog still sees
    a genuinely silent worker, because a retained stamp keeps ageing, and it
    still sees a worker that has never spoken, because there is nothing to
    retain.
    """
    parsed = parse_iso(observed)
    return parsed if parsed is not None else previous


def parse_iso(value: Any) -> datetime | None:
    if not isinstance(value, str) or not value:
        return None
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)


def age_seconds(value: Any, now: datetime) -> float | None:
    parsed = parse_iso(value)
    if parsed is None:
        return None
    return max(0.0, (now - parsed).total_seconds())


def relative(value: Any, now: datetime) -> str:
    """Short and human: never a bare timestamp nobody can read at a glance."""
    seconds = age_seconds(value, now)
    if seconds is None:
        return "ยังไม่เคย"
    if seconds < 10:
        return "เมื่อสักครู่"
    if seconds < 60:
        return f"{int(seconds)} วินาทีที่แล้ว"
    if seconds < 3600:
        return f"{int(seconds // 60)} นาทีที่แล้ว"
    if seconds < 86400:
        return f"{int(seconds // 3600)} ชั่วโมงที่แล้ว"
    return f"{int(seconds // 86400)} วันที่แล้ว"


def clock(value: Any) -> str:
    """Time of day, in Thai time. `-` when there is nothing to show."""
    parsed = parse_iso(value)
    if parsed is None:
        return "-"
    return parsed.astimezone(THAI_TZ).strftime("%H:%M:%S")


def thai_datetime(value: Any) -> str:
    """
    A moment, written the way it is read here: 08/09/2026 13:35:30.

    The one place a timestamp becomes text for the screen. Anything that
    formats a date and time by slicing the ISO string instead - which is how
    the log view and the last-sync line used to do it - shows UTC, and a
    เจ้าหน้าที่ comparing it with the clock in the corner of their screen finds
    the program seven hours behind.
    """
    parsed = parse_iso(value)
    if parsed is None:
        return "-"
    return parsed.astimezone(THAI_TZ).strftime("%d/%m/%Y %H:%M:%S")


def elapsed(value: Any, now: datetime) -> str:
    seconds = age_seconds(value, now)
    if seconds is None:
        return "-"
    minutes, secs = divmod(int(seconds), 60)
    hours, minutes = divmod(minutes, 60)
    if hours:
        return f"{hours} ชม. {minutes} นาที"
    if minutes:
        return f"{minutes} นาที {secs} วินาที"
    return f"{secs} วินาที"


def number(value: Any) -> str:
    try:
        return f"{int(value):,}"
    except (TypeError, ValueError):
        return "0"


# --------------------------------------------------------------- state mapping

_CENTRAL_TEXT = {
    "CONNECTED": ("ok", "เชื่อมต่อแล้ว"),
    "NETWORK_ERROR": ("danger", "ติดต่อไม่ได้"),
    "CLOCK_SKEW": ("danger", "เวลาเครื่องไม่ตรง"),
    "CREDENTIAL_REVOKED": ("danger", "สิทธิ์ของ Agent นี้ถูกยกเลิก"),
    "AUTH_ERROR": ("danger", "ศูนย์กลางปฏิเสธคำขอ"),
    "STALE": ("warn", "ไม่ได้ติดต่อมานาน"),
    "UNKNOWN": ("muted", "ยังไม่ทราบ"),
}

_JHCIS_TEXT = {
    "CONNECTED": ("ok", "เชื่อมต่อแล้ว"),
    "UNREACHABLE": ("danger", "ต่อไม่ได้"),
    "UNKNOWN": ("muted", "ยังไม่ทราบ"),
}

_PHASE_TEXT = {
    "IDLE": ("muted", "พร้อมทำงาน"),
    "READING": ("ok", "กำลังอ่านข้อมูลจาก JHCIS"),
    "UPLOADING": ("ok", "กำลังส่งข้อมูลขึ้นศูนย์กลาง"),
    "VERIFYING": ("ok", "กำลังตรวจสอบความครบถ้วน"),
    "SUCCESS": ("ok", "ซิงก์สำเร็จ"),
    "ERROR": ("danger", "ซิงก์ไม่สำเร็จ"),
}

#: Phases during which starting another run would collide with this one.
ACTIVE_PHASES = {"READING", "UPLOADING", "VERIFYING"}


def central_status(
    status: dict[str, Any], credential: dict[str, Any], now: datetime
) -> StatusItem:
    """
    The link to the Central API.

    Enrolment comes first: an agent that has never been given a credential is
    not "disconnected", it is not set up yet, and saying so points at the thing
    to do about it. After that, a connection is reported only while its
    acknowledgement is recent.
    """
    if not credential:
        return StatusItem(
            "central",
            "ศูนย์กลาง",
            "muted",
            "ยังไม่ได้ลงทะเบียน",
            "ใส่รหัสลงทะเบียนที่หน้าการเชื่อมต่อ",
        )

    state = str(status.get("centralState") or "UNKNOWN")
    ack = status.get("centralAckAt")
    seconds = age_seconds(ack, now)

    if state == "CONNECTED" and (seconds is None or seconds > STALE_AFTER_SECONDS):
        # It said connected, but not recently enough to still be believed.
        state = "STALE"

    tone, text = _CENTRAL_TEXT.get(state, _CENTRAL_TEXT["UNKNOWN"])
    detail = f"ยืนยันล่าสุด {relative(ack, now)}" if ack else "ยังไม่เคยติดต่อสำเร็จ"
    if state == "CREDENTIAL_REVOKED":
        detail = "ต้องลงทะเบียนใหม่กับผู้ดูแลระบบ"
    elif state == "CLOCK_SKEW":
        # Never "re-enrol": the credential is fine, the clock is not. Saying
        # otherwise is what sent someone to re-register a working machine.
        detail = "ระบบหยุดส่งข้อมูลชั่วคราวเพื่อความปลอดภัย กำลังซิงก์เวลาให้อัตโนมัติ"
    elif state == "AUTH_ERROR":
        detail = "ศูนย์กลางไม่รับคำขอนี้ ดูรายละเอียดในบันทึกการทำงาน"
    return StatusItem("central", "ศูนย์กลาง", tone, text, detail)


def jhcis_status(status: dict[str, Any], now: datetime) -> StatusItem:
    state = str(status.get("jhcisState") or "UNKNOWN")
    checked = status.get("jhcisCheckedAt")
    seconds = age_seconds(checked, now)

    if state == "CONNECTED" and (seconds is None or seconds > STALE_AFTER_SECONDS):
        state = "UNKNOWN"

    tone, text = _JHCIS_TEXT.get(state, _JHCIS_TEXT["UNKNOWN"])
    detail = f"ตรวจล่าสุด {relative(checked, now)}" if checked else "ยังไม่เคยตรวจ"
    return StatusItem("jhcis", "JHCIS", tone, text, detail)


def worker_status(running: bool, error: str | None, now: datetime) -> StatusItem:
    if running:
        return StatusItem(
            "worker", "ตัวทำงานเบื้องหลัง", "ok", "กำลังทำงาน", "ซิงก์ตามเวลาที่ตั้งไว้"
        )
    detail = (error or "")[:80] or "เปิดใหม่ได้ที่หน้าตั้งค่า"
    return StatusItem("worker", "ตัวทำงานเบื้องหลัง", "danger", "หยุดอยู่", detail)


def sync_control_status(status: dict[str, Any]) -> StatusItem | None:
    """
    The card that appears only when the centre has stopped this สถานบริการ.
    
    It exists because every honest way of describing a paused Agent with the
    cards we already had was wrong. It is not offline - it is talking to the
    centre right now. Its credential is not revoked - that message sent a
    clinic hunting for a fault that did not exist once already, over a clock
    error. It is not broken. It has been told to stop, by a person, for a
    reason, and the only useful thing the screen can do is say so and name the
    reason.
    """
    if str(status.get("syncControlState") or "RUNNING") != "PAUSED":
        return None
    reason = str(status.get("pauseReason") or "").strip()
    detail = f"เหตุผล: {reason}" if reason else "Agent ยังเชื่อมต่อกับศูนย์กลางตามปกติ"
    return StatusItem(
        key="control",
        label="การซิงก์",
        tone="warn",
        text="หยุดโดยผู้ดูแลระบบ",
        detail=detail,
    )


def paused_notice(status: dict[str, Any]) -> str | None:
    """
    What to tell somebody at the clinic who presses "ซิงก์ตอนนี้" while paused.
    
    Says what happened, that nothing is wrong with their machine, and who can
    undo it - so nobody spends an afternoon reinstalling an Agent that is
    working perfectly.
    """
    if str(status.get("syncControlState") or "RUNNING") != "PAUSED":
        return None
    reason = str(status.get("pauseReason") or "").strip()
    lines = [
        "การซิงก์ถูกหยุดโดยผู้ดูแลระบบส่วนกลาง",
        "Agent ยังเชื่อมต่อกับศูนย์กลางตามปกติ แต่หยุดส่งข้อมูล JHCIS ชั่วคราว",
    ]
    if reason:
        lines.append(f"เหตุผล: {reason}")
    lines.append("ต้องให้ผู้ดูแลระบบส่วนกลางเปิดการซิงก์อีกครั้ง")
    return "\n".join(lines)


def system_status(
    status: dict[str, Any],
    credential: dict[str, Any],
    worker_running: bool,
    worker_error: str | None,
    now: datetime | None = None,
) -> list[StatusItem]:
    """The three cards at the top of the overview, in reading order."""
    moment = now or datetime.now(timezone.utc)
    cards = [
        jhcis_status(status, moment),
        central_status(status, credential, moment),
        worker_status(worker_running, worker_error, moment),
    ]
    # Added rather than substituted: an operator still needs to see that JHCIS
    # and the centre are both fine, which is most of the reassurance that a
    # pause is deliberate and not a fault.
    control = sync_control_status(status)
    if control:
        cards.append(control)
    return cards


def tray_status(
    status: dict[str, Any],
    cards: list[StatusItem],
    worker_running: bool,
    worker_error: str | None,
    sync_active: bool,
) -> str:
    tones = {card.key: card.tone for card in cards}
    if worker_error and not worker_running:
        return "ERROR"
    if not worker_running:
        return "OFFLINE"
    if status.get("centralState") in {"AUTH_ERROR", "CREDENTIAL_REVOKED", "CLOCK_SKEW"}:
        return "ERROR"
    if tones.get("central") != "ok":
        return "OFFLINE"
    if "control" in tones:
        return "PAUSED"
    if status.get("syncPhase") == "ERROR" or tones.get("jhcis") == "danger":
        return "ERROR"
    return "SYNCING" if sync_active else "ONLINE"


def sync_view(status: dict[str, Any], now: datetime | None = None) -> SyncView:
    """
    The current-sync card.

    Progress counts rows the centre has confirmed, not rows read out of JHCIS:
    reading races ahead of uploading, and a bar that reaches 100% while data is
    still being sent teaches people not to trust it.
    """
    moment = now or datetime.now(timezone.utc)
    phase = str(status.get("syncPhase") or "IDLE")
    tone, headline = _PHASE_TEXT.get(phase, _PHASE_TEXT["IDLE"])

    if phase == "ERROR":
        message = str(status.get("lastError") or status.get("message") or "")
        if message:
            headline = f"ซิงก์ไม่สำเร็จ: {message}"

    expected = int(status.get("recordsExpected") or 0)
    extracted = int(status.get("recordsExtracted") or 0)
    uploaded = int(status.get("recordsUploaded") or 0)
    accepted = int(status.get("recordsAccepted") or 0)
    rejected = int(status.get("recordsRejected") or 0)
    pending = int(status.get("pendingChunks") or 0)

    delivered = accepted + rejected
    if expected > 0:
        progress = min(1.0, max(0.0, delivered / expected))
    elif phase == "SUCCESS":
        progress = 1.0
    else:
        progress = 0.0

    range_from = status.get("rangeFrom")
    range_to = status.get("rangeTo")
    range_text = (
        f"{range_from} ถึง {range_to}" if range_from and range_to else "ยังไม่ได้เลือกช่วง"
    )

    counters = [
        ("อ่านจาก JHCIS", f"{number(extracted)} / {number(expected)}"),
        ("ส่งออกแล้ว", number(uploaded)),
        ("ศูนย์กลางรับแล้ว", number(accepted)),
        ("ปฏิเสธ", number(rejected)),
        ("คิวรอส่ง", f"{number(pending)} ชุด"),
    ]

    active = phase in ACTIVE_PHASES
    return SyncView(
        headline=headline,
        tone=tone,
        range_text=range_text,
        progress=progress,
        percent_text=f"{int(round(progress * 100))}%",
        counters=counters,
        started_text=clock(status.get("syncStartedAt")),
        elapsed_text=elapsed(status.get("syncStartedAt"), moment) if active else "-",
        active=active,
        busy_reason="กำลังซิงก์อยู่ ต้องรอให้รอบนี้เสร็จก่อน" if active else "",
    )


# ------------------------------------------------------------------ the clock

CLOCK_HEALTHY_SECONDS = 120
CLOCK_SKEW_LIMIT_SECONDS = 300

_CLOCK_TEXT = {
    "HEALTHY": ("ok", "ปกติ"),
    "WARNING": ("warn", "คลาดเคลื่อนเล็กน้อย"),
    "SYNCING": ("warn", "กำลังซิงก์เวลา"),
    "CLOCK_SKEW": ("danger", "เวลาเครื่องคลาดเคลื่อน"),
    "CLOCK_SYNC_FAILED": ("danger", "ซิงก์เวลา Windows ไม่สำเร็จ"),
    "UNKNOWN": ("muted", "ยังไม่ทราบ"),
}


def skew_text(seconds: Any) -> str:
    """"X นาที Y วินาที", without a sign - the direction is in the detail line."""
    try:
        total = abs(int(seconds))
    except (TypeError, ValueError):
        return "-"
    minutes, remainder = divmod(total, 60)
    if minutes:
        return f"{minutes} นาที {remainder} วินาที"
    return f"{remainder} วินาที"


def clock_status(status: dict[str, Any], now: datetime | None = None) -> StatusItem:
    """
    The clock card.

    Shows both times when they disagree, because "your clock is wrong" is not
    something a person can act on, and "this PC says 12:47, the centre says
    13:28" is. The centre's time is reconstructed from the measured difference
    rather than stored separately - one number, no chance of the two drifting
    apart in the file.
    """
    moment = now or datetime.now(timezone.utc)
    state = str(status.get("clockState") or "UNKNOWN")
    tone, text = _CLOCK_TEXT.get(state, _CLOCK_TEXT["UNKNOWN"])
    checked = status.get("lastClockCheckAt")
    skew = status.get("clockSkewSeconds")

    if state in ("HEALTHY", "UNKNOWN") or skew is None:
        detail = f"ตรวจล่าสุด {relative(checked, moment)}" if checked else "ยังไม่เคยตรวจ"
        return StatusItem("clock", "เวลาเครื่อง", tone, text, detail)

    try:
        offset = int(skew)
    except (TypeError, ValueError):
        offset = 0
    central = moment - timedelta(seconds=offset)
    detail = (
        f"เวลาเครื่องนี้ {thai_time(moment)} · เวลาศูนย์กลาง {thai_time(central)}"
        f" · คลาดเคลื่อน {skew_text(offset)}"
    )
    if state == "CLOCK_SYNC_FAILED":
        detail += " · กรุณาตรวจสอบการตั้งค่าวันที่และเวลาของ Windows"
    return StatusItem("clock", "เวลาเครื่อง", tone, text, detail)


def thai_time(value: datetime) -> str:
    return value.astimezone(THAI_TZ).strftime("%H:%M:%S")


# ----------------------------------------------------------------- the updater


def update_status(
    status: dict[str, Any], installed: str, now: datetime | None = None
) -> StatusItem:
    """
    The update card.

    "เป็นเวอร์ชันล่าสุดแล้ว" is the normal state and the boring one, which is
    the point: staff should never have to think about this. When an update is
    found but cannot be installed unattended - no published hash to check it
    against - it says so rather than pretending it will happen on its own.
    """
    moment = now or datetime.now(timezone.utc)
    latest = str(status.get("updateLatestVersion") or "")
    state = str(status.get("updateState") or "UNKNOWN")
    checked = status.get("updateCheckedAt")

    if state == "BLOCKED":
        return StatusItem(
            "update", "สถานะอัปเดต", "warn", f"พบรุ่น {latest} แต่ติดตั้งอัตโนมัติไม่ได้",
            str(status.get("updateDetail") or "ต้องติดตั้งด้วยตนเอง"),
        )
    if state == "DOWNLOADING":
        return StatusItem("update", "สถานะอัปเดต", "warn", f"กำลังดาวน์โหลดรุ่น {latest}", "")
    if state == "READY":
        return StatusItem(
            "update", "สถานะอัปเดต", "warn", f"ดาวน์โหลดอัปเดตแล้ว (รุ่น {latest})",
            "รอการซิงก์ปัจจุบันเสร็จก่อนติดตั้ง",
        )
    if state == "AVAILABLE" and latest:
        return StatusItem("update", "สถานะอัปเดต", "warn", f"มีรุ่นใหม่ {latest}", "จะติดตั้งให้อัตโนมัติ")
    if state == "FAILED":
        return StatusItem(
            "update", "สถานะอัปเดต", "danger", "อัปเดตไม่สำเร็จ",
            str(status.get("updateDetail") or "จะลองใหม่ในรอบถัดไป"),
        )

    detail = f"ตรวจล่าสุด {relative(checked, moment)}" if checked else "ยังไม่เคยตรวจ"
    return StatusItem("update", "สถานะอัปเดต", "ok", "เป็นเวอร์ชันล่าสุดแล้ว", detail)


def next_sync_text(
    settings: dict[str, Any],
    state: dict[str, Any],
    now: datetime | None = None,
    status: dict[str, Any] | None = None,
) -> str:
    """
    When the next sync will actually happen.

    The scheduler in cli.ts already decides this - it applies the deterministic
    stagger that keeps twenty clinics from arriving in the same second - and
    publishes the answer as status.nextSyncAt. That value is the truth, and the
    screen reads it rather than working it out again: a second implementation
    here would drift from the first the moment either changed, and the operator
    would be told a time the agent has no intention of keeping.

    The calculation below is the fallback, for an agent old enough not to
    publish the field, or a scheduler that has not ticked yet. It describes the
    settings rather than the schedule, so it does not know about the stagger
    and can be a few minutes optimistic.
    """
    # Thai time throughout: the clock times an operator typed are Thai
    # wall-clock times, so the comparison has to happen in that zone.
    moment = (now or datetime.now(timezone.utc)).astimezone(THAI_TZ)

    published = parse_iso((status or {}).get("nextSyncAt"))
    if published is not None:
        real = published.astimezone(THAI_TZ)
        if real <= moment:
            return "ถึงกำหนดแล้ว"
        # Seconds are shown when the stagger moved the run off the minute:
        # 08:00:27 is the honest answer, and rounding it back to 08:00 would
        # hide exactly the difference this field exists to report.
        clock_text = real.strftime("%H:%M:%S" if real.second else "%H:%M")
        return f"{clock_text} น. ({relative_future(real, moment)})"

    candidates: list[datetime] = []

    interval = int(settings.get("syncIntervalMinutes") or 0)
    if interval > 0:
        last = parse_iso(state.get("lastSyncAt"))
        base = last.astimezone(THAI_TZ) if last else moment
        candidates.append(base + timedelta(minutes=interval))

    for entry in settings.get("dailyTimes") or []:
        text = str(entry).strip()
        if len(text) != 5 or text[2] != ":":
            continue
        try:
            hour, minute = int(text[:2]), int(text[3:])
        except ValueError:
            continue
        today = moment.replace(hour=hour, minute=minute, second=0, microsecond=0)
        candidates.append(today if today > moment else today + timedelta(days=1))

    if not candidates:
        return "ไม่ได้ตั้งเวลาไว้"

    soonest = min(candidates)
    if soonest <= moment:
        return "ถึงกำหนดแล้ว"
    return f"{soonest.strftime('%H:%M')} น. ({relative_future(soonest, moment)})"


def relative_future(when: datetime, now: datetime) -> str:
    seconds = max(0, int((when - now).total_seconds()))
    if seconds < 60:
        return "อีกไม่ถึงนาที"
    if seconds < 3600:
        return f"อีก {seconds // 60} นาที"
    if seconds < 86400:
        return f"อีก {seconds // 3600} ชั่วโมง"
    return f"อีก {seconds // 86400} วัน"
