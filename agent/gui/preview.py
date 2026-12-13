"""Offline design preview of the actual SDC Agent widgets and view models."""

import argparse
import tempfile
from datetime import datetime, timezone
from pathlib import Path

import customtkinter as ctk

import sdc_agent_gui as gui


class PreviewBridge:
    def __init__(self):
        self.prefs = {
            "autoSyncEnabled": False, "syncIntervalMinutes": 60,
            "startWithWindows": False, "minimizeToTray": True,
        }
        self.connection = {
            "host": "127.0.0.1", "port": 1, "database": "sample", "user": "demo_readonly",
        }
        self.env = {"CENTRAL_API_URL": "http://127.0.0.1:1"}
        self.commands = []

    def status(self):
        return {"lastWorkerTickAt": datetime.now(timezone.utc).isoformat()}

    def state(self):
        return {}

    def credential(self):
        return {}

    def settings(self):
        return self.prefs.copy()

    def save_settings(self, patch):
        self.prefs.update(patch)
        return self.settings()

    def read_env(self):
        return self.env.copy()

    def write_env(self, values):
        self.env.update(values)

    def jhcis_settings(self):
        return self.connection.copy()

    def save_jhcis(self, values):
        self.connection.update({key: values[key] for key in self.connection})
        return gui.CommandResult(True, "บันทึกค่าตัวอย่างแล้ว")

    def queue_depth(self):
        return 0, 0

    def start_background(self):
        return None

    def stop_background(self):
        pass

    def background_running(self):
        return True

    def consume_worker_exit(self):
        return None

    def note(self, message, metadata):
        pass

    def agent_version(self):
        return "1.1.24"

    def run(self, args, timeout=3600):
        self.commands.append(args[0])
        return gui.CommandResult(True, "พรีวิวออฟไลน์: ไม่มีการเชื่อมต่อระบบจริง")

    def enroll_command(self, token, url):
        return ["enroll"]

    def latest_log(self, lines=200):
        return "\n".join((
            "07:55:57  WARN   worker exited unexpectedly",
            "07:55:58  WARN   watchdog restarting worker",
            "07:56:03  INFO   worker started",
            "07:58:03  ERROR  command failed",
            "07:58:04  WARN   worker exited unexpectedly",
            "07:58:05  WARN   watchdog restarting worker",
            "07:58:06  ERROR  command failed",
            "07:58:08  WARN   worker exited unexpectedly",
        ))


class PreviewApp(gui.AgentApp):
    def _apply_version(self, version):
        title = self.title()
        super()._apply_version(version)
        self.title(title)

    def _run_task(self, name):
        return True, "พรีวิวออฟไลน์: ไม่มีการเรียกงาน Windows"

    def _open_time_settings(self):
        self.connection_hint.configure(text="พรีวิวออฟไลน์: ไม่มีการเปิดการตั้งค่า Windows")

    def _on_close(self):
        self.destroy()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--screen", choices=("overview", "sync", "connection", "registration", "settings", "logs"),
                        default="overview")
    parser.add_argument("--size", default="1200x760")
    parser.add_argument("--scale", type=float, choices=(1.0, 1.25, 1.5), default=1.0)
    parser.add_argument("--check", action="store_true", help="Exercise the native widgets and exit.")
    args = parser.parse_args()
    gui.AgentBridge = PreviewBridge
    gui.TRAY_AVAILABLE = False
    gui.set_autostart = lambda enabled: "พรีวิวออฟไลน์: ไม่มีการแก้ค่าเริ่มต้น Windows"
    with tempfile.TemporaryDirectory(prefix="sdc-agent-ui-preview-") as data:
        gui.data_dir = lambda: Path(data)
        (Path(data) / "logs").mkdir()
        app = PreviewApp()
        ctk.set_widget_scaling(args.scale)
        ctk.set_window_scaling(args.scale)
        app.geometry(f"{args.size}+20+8")
        page = "connection" if args.screen == "registration" else args.screen
        app._select_page(page)
        app._refresh()
        if args.screen == "registration":
            def show_registration():
                central = app.env_entries["CENTRAL_API_URL"].master.master
                page_frame = app.pages["connection"]
                top = central.winfo_rooty() - page_frame.winfo_rooty()
                app.content.yview_moveto(max(0, top - 10) / page_frame.winfo_reqheight())

            app.after(300, show_registration)
        app.title(f"SDC Agent UI Preview — {args.screen}")
        if args.check:
            check_widgets(app)
            app.destroy()
        else:
            app.mainloop()


def check_widgets(app):
    def raise_callback_error(kind, value, traceback):
        raise value.with_traceback(traceback)

    app.report_callback_exception = raise_callback_error
    for width, mode in ((1200, 0), (900, 1), (690, 2)):
        app.geometry(f"{width}x600+20+8")
        app.update()
        assert app.layout_mode == mode, (width, app.layout_mode)
        for key, page in app.pages.items():
            app._select_page(key)
            app._refresh()
            app.update()
            assert page.winfo_ismapped(), key
            assert all(not other.winfo_ismapped()
                       for name, other in app.pages.items() if name != key)
        assert app.env_entries["JHCIS_DB_PASSWORD"].cget("show") == "*"
    app.log_level.set("เฉพาะ ERROR")
    app._render_log(force=True)
    assert len(app.log_box.get("1.0", "end").strip().splitlines()) == 2
    app.log_level.set("ทั้งหมด")
    app._render_log(force=True)
    assert len(app.log_box.get("1.0", "end").strip().splitlines()) == 8
    assert app.progress.get() == app.sync_progress.get() == 0
    assert app.summary_labels["next_sync"].cget("text") == "ปิดการซิงก์อัตโนมัติ"
    app.times_entry.insert(0, "02:00, 18:00")
    app._save_settings()
    assert app.bridge.settings()["dailyTimes"] == ["02:00", "18:00"]
    app._enroll()
    assert app.connection_hint.cget("text") == "กรุณากรอกรหัสลงทะเบียน"
    assert app.bridge.commands == []
    print("PASS: native navigation, responsive geometry, log filters, data bindings, settings and enrollment validation")


if __name__ == "__main__":
    main()
