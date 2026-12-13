"""Raster artwork from the approved native UI handoff."""

from functools import lru_cache
from pathlib import Path
import tkinter as tk

import customtkinter as ctk
from PIL import Image, ImageColor, ImageDraw, ImageTk

_BRANDING = Path(__file__).resolve().parent / "branding"
_ICONS = "home sync link settings logs database activity calendar layers clock send check x hourglass cloud windows folder copy".split()


@lru_cache(maxsize=1)
def _atlas():
    with Image.open(_BRANDING / "sdc-agent-ui-art.png") as image:
        return image.convert("RGBA")


@lru_cache(maxsize=64)
def icon(name, colour, size=22):
    index = _ICONS.index(name)
    x, y = index % 8 * 64, index // 8 * 64
    alpha = _atlas().crop((x, y, x + 64, y + 64)).getchannel("A")
    picture = Image.new("RGBA", (64, 64), colour)
    picture.putalpha(alpha)
    return ctk.CTkImage(picture, size=(size, size))


@lru_cache(maxsize=3)
def decoration(name):
    if name == "mark":
        with Image.open(_BRANDING / "sdc-agent-ui-mark.png") as image:
            return ctk.CTkImage(image.copy(), size=(42, 42))
    box, size = {
        "sidebar": ((0, 192, 440, 512), (200, 145)),
        "sync": ((0, 512, 760, 752), (380, 120)),
    }[name]
    return ctk.CTkImage(_atlas().crop(box), size=size)


@lru_cache(maxsize=24)
def _gradient(width, height, colours=("#c48630", "#74536d"), outline="#f4bd59"):
    start, end = map(ImageColor.getrgb, colours)
    strip = Image.new("RGB", (width, 1))
    strip.putdata([
        tuple(round(a + (b - a) * x / max(1, width - 1)) for a, b in zip(start, end))
        for x in range(width)
    ])
    picture = strip.resize((width, height)).convert("RGBA")
    mask = Image.new("L", (width, height))
    bounds = (0, 0, width - 1, height - 1)
    ImageDraw.Draw(mask).rounded_rectangle(bounds, radius=9, fill=255)
    picture.putalpha(mask)
    if outline:
        ImageDraw.Draw(picture).rounded_rectangle((1, 1, width - 2, height - 2), radius=8, outline=outline)
    return picture


class Card(ctk.CTkFrame):
    """Rounded panel with a quiet, DPI-scaled shadow along its bottom edge."""

    def _draw(self, no_color_updates=False):
        super()._draw(no_color_updates)
        self._canvas.delete("card_elevation")
        width = self._apply_widget_scaling(self._current_width)
        height = self._apply_widget_scaling(self._current_height)
        inset = self._apply_widget_scaling(12)
        if width > inset * 2 and height > inset * 2:
            for offset, colour in ((1, "#d6dfe9"), (2, "#e8edf3")):
                y = height - self._apply_widget_scaling(offset)
                self._canvas.create_line(inset, y, width - inset, y, fill=colour, tags="card_elevation")


class GradientButton(ctk.CTkButton):
    """Keep the existing CTk command and input bindings with a gradient face."""

    def __init__(self, parent, label, **kwargs):
        self.label = label
        super().__init__(parent, text="", **kwargs)

    def _draw(self, no_color_updates=False):
        super()._draw(no_color_updates)
        canvas = self._canvas
        canvas.delete("gradient_face")
        width = round(self._apply_widget_scaling(self._current_width))
        height = round(self._apply_widget_scaling(self._current_height))
        if width < 4 or height < 4:
            return
        self.gradient_image = ImageTk.PhotoImage(
            _gradient(width, height, ("#e68a20", "#c61777"), None), master=canvas
        )
        canvas.create_image(0, 0, anchor="nw", image=self.gradient_image, tags="gradient_face")
        self.check_image = icon("check", "#ffffff", 17).create_scaled_photo_image(
            self._get_widget_scaling(), "light"
        )
        canvas.create_image(self._apply_widget_scaling(16), height / 2, image=self.check_image,
                            tags="gradient_face")
        canvas.create_text(width / 2 + self._apply_widget_scaling(6), height / 2, text=self.label,
                           fill="#ffffff", font=self._apply_font_scaling(self._font), tags="gradient_face")
        if canvas.focus_get() == canvas:
            canvas.create_rectangle(3, 3, width - 4, height - 4, outline="#ffffff", tags="gradient_face")


class NavigationButton(ctk.CTkFrame):
    """Two-line navigation with visible keyboard focus on the native canvas."""

    def __init__(self, parent, title, subtitle, glyph, command):
        super().__init__(parent, height=49, fg_color="transparent")
        self.title, self.subtitle, self.glyph = title, subtitle, glyph
        self.selected = False
        self.pointer_focus = False
        self.canvas = tk.Canvas(self, bg="#10343d", highlightthickness=0, takefocus=True, cursor="hand2")
        self.canvas.pack(fill="both", expand=True)
        self.pack_propagate(False)
        for event in ("<Configure>", "<FocusIn>", "<FocusOut>", "<Enter>", "<Leave>"):
            self.canvas.bind(event, self._paint)
        self.canvas.bind("<Button-1>", self._pointer_press)
        for event in ("<ButtonRelease-1>", "<Return>", "<space>"):
            self.canvas.bind(event, lambda _: command())

    def select(self, selected):
        self.selected = selected
        self._paint()

    def _pointer_press(self, _event):
        self.pointer_focus = True
        self.canvas.focus_set()
        self._paint()

    def _paint(self, event=None):
        canvas = self.canvas
        if event and event.type == tk.EventType.FocusOut:
            self.pointer_focus = False
        width, height = canvas.winfo_width(), canvas.winfo_height()
        if width < 4 or height < 4:
            return
        canvas.delete("all")
        if self.selected:
            self.gradient = ImageTk.PhotoImage(_gradient(width, height), master=canvas)
            canvas.create_image(0, 0, anchor="nw", image=self.gradient)
        elif event and event.type == tk.EventType.Enter:
            canvas.create_rectangle(0, 0, width, height, fill="#214e56", outline="")
        if canvas.focus_get() == canvas and not self.pointer_focus:
            canvas.create_rectangle(3, 3, width - 4, height - 4, outline="#f4bd59")
        scale = self._get_widget_scaling()
        mark = icon(self.glyph, "#f1f7f8", 21)
        self.mark = mark.create_scaled_photo_image(scale, "light")
        canvas.create_image(16 * scale, height / 2, anchor="w", image=self.mark)
        canvas.create_text(47 * scale, height * .35, text=self.title, anchor="w",
                           fill="#ffffff", font=("Segoe UI", 11, "bold"))
        canvas.create_text(47 * scale, height * .70, text=self.subtitle, anchor="w",
                           fill="#deebef", font=("Segoe UI", 9))
