"""Focused checks for the packaged artwork and tray status overlays."""

from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest import TestCase, main
from unittest.mock import patch

from PIL import Image

import sdc_agent_gui as gui
import theme


class BrandingTest(TestCase):
    def test_multiframe_icons_preserve_transparency(self):
        web = gui.BRANDING_DIR.parents[2] / "src/app/favicon.ico"
        for path in (gui.BRANDING_DIR / "sdc-agent.ico", web):
            with self.subTest(path=path.name), Image.open(path) as image:
                sizes = {(size, size) for size in (16, 20, 24, 32, 48, 64, 128, 256)}
                self.assertEqual(image.ico.sizes(), sizes)
                for size in sizes:
                    alpha = image.ico.getimage(size).convert("RGBA").getchannel("A")
                    self.assertEqual(alpha.getextrema(), (0, 255))

    def test_tray_badges_differ_and_leave_artwork_outside_corner_intact(self):
        mark = gui.brand_mark()
        self.assertEqual((mark.mode, mark.size), ("RGBA", (64, 64)))
        self.assertEqual(mark.getchannel("A").getextrema(), (0, 255))
        badges = []
        for state in gui.TRAY_STATES:
            with self.subTest(state=state):
                image = gui.tray_image(state)
                self.assertEqual(image.crop((0, 0, 64, 35)).tobytes(), mark.crop((0, 0, 64, 35)).tobytes())
                self.assertEqual(image.crop((0, 35, 35, 64)).tobytes(), mark.crop((0, 35, 35, 64)).tobytes())
                badges.append(image.crop((35, 35, 64, 64)).convert("L").tobytes())
        self.assertEqual(len(set(badges)), 5)

    def test_tray_fallback_remains_available_when_assets_are_missing(self):
        with patch.object(gui, "BRANDING_DIR", Path(__file__).resolve() / "absent"):
            self.assertIsNone(gui.brand_mark())
            self.assertEqual(gui.tray_image("ERROR").size, (64, 64))

    def test_tray_status_reuses_effective_gui_evidence(self):
        now = datetime.now(timezone.utc)
        online = {"centralState": "CONNECTED", "centralAckAt": now.isoformat()}
        scenarios = [
            (online, True, None, "ONLINE"),
            ({**online, "syncPhase": "UPLOADING"}, True, None, "SYNCING"),
            ({**online, "syncControlState": "PAUSED"}, True, None, "PAUSED"),
            ({**online, "syncPhase": "ERROR"}, True, None, "ERROR"),
            ({**online, "centralState": "AUTH_ERROR"}, True, None, "ERROR"),
            ({**online, "centralState": "NETWORK_ERROR"}, True, None, "OFFLINE"),
            ({**online, "centralAckAt": (now - timedelta(minutes=3)).isoformat()}, True, None, "OFFLINE"),
            (online, False, None, "OFFLINE"),
            (online, False, "fixture startup error", "ERROR"),
        ]
        for status, running, error, expected in scenarios:
            with self.subTest(expected=expected, status=status):
                cards = theme.system_status(status, {"fixture": True}, running, error, now)
                view = theme.sync_view(status, now)
                self.assertEqual(theme.tray_status(status, cards, running, error, view.active), expected)


if __name__ == "__main__":
    main()
