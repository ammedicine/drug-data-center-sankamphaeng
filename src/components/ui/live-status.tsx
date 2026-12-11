"use client";

import { useCallback, useEffect, useRef, useState, useTransition } from "react";

import {
  LIVE_POLL_HIDDEN_SECONDS,
  LIVE_POLL_SECONDS,
  isFresh,
} from "@/lib/shared/agent-status";
import { liveSignature, shouldRefresh } from "@/lib/shared/live-signature";

export interface LiveAgent {
  id: string;
  name: string;
  facilityCode: string;
  facilityName: string;
  status: string;
  jhcisState: "CONNECTED" | "UNREACHABLE" | "UNKNOWN";
  version: string | null;
  hostname: string | null;
  ipAddress: string | null;
  macAddress: string | null;
  networkInterface: string | null;
  lastHeartbeatAt: string | null;
  lastJhcisCheckAt: string | null;
  lastSuccessfulSyncAt: string | null;
  lastSyncedVisitDate: string | null;
  pendingBatches: number;
  lastError: string | null;
  ownerName: string | null;
}

export interface LiveBatch {
  agentId: string;
  agentName: string;
  facilityCode: string;
  batchRef: string;
  rangeFrom: string | null;
  rangeTo: string | null;
  recordsRead: number;
  recordsAccepted: number;
  recordsRejected: number;
  progress: number;
  ownerName: string | null;
}

export interface LiveSnapshot {
  serverTime: string;
  agents: LiveAgent[];
  running: LiveBatch[];
}

/**
 * Keeps a page's status current without a reload.
 *
 * The pages are server-rendered, so what they show is true at the moment they
 * were requested and drifts from then on - which is why a sync could finish
 * and the screen still say it was running. This asks the server again on a
 * timer and hands back the answer.
 *
 * Polling slows right down while the tab is hidden. A dashboard left open on a
 * spare monitor for a week should not cost a request every five seconds for a
 * week, and nobody is reading it anyway; it catches up the moment the tab is
 * looked at again.
 */
export function useLiveStatus(initial?: LiveSnapshot | null) {
  const [snapshot, setSnapshot] = useState<LiveSnapshot | null>(
    initial ?? null,
  );
  const [stale, setStale] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    let cancelled = false;

    const tick = async () => {
      try {
        const response = await fetch("/api/sync/live", { cache: "no-store" });
        if (!response.ok) throw new Error(String(response.status));
        const data = (await response.json()) as LiveSnapshot;
        if (!cancelled) {
          setSnapshot(data);
          setStale(false);
        }
      } catch {
        // A failed poll leaves the last answer on screen and marks it as no
        // longer current, rather than blanking a page someone is reading.
        if (!cancelled) setStale(true);
      } finally {
        if (!cancelled) {
          const seconds =
            typeof document !== "undefined" &&
            document.visibilityState === "hidden"
              ? LIVE_POLL_HIDDEN_SECONDS
              : LIVE_POLL_SECONDS;
          timer.current = setTimeout(tick, seconds * 1000);
        }
      }
    };

    void tick();

    // Coming back to the tab should show current data immediately, not after
    // waiting out the slow interval it was using while hidden.
    const onVisible = () => {
      if (document.visibilityState === "visible") {
        if (timer.current) clearTimeout(timer.current);
        void tick();
      }
    };
    document.addEventListener("visibilitychange", onVisible);

    return () => {
      cancelled = true;
      if (timer.current) clearTimeout(timer.current);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, []);

  return { snapshot, stale };
}

/** Small "as of" line, so a reader can see the page is keeping itself current. */
export function LiveIndicator({
  serverTime,
  stale,
}: {
  serverTime: string | null;
  stale: boolean;
}) {
  const [, force] = useState(0);

  // Re-render on a timer so "8 วินาทีที่แล้ว" keeps counting between polls.
  useEffect(() => {
    const id = setInterval(() => force((n) => n + 1), 1000);
    return () => clearInterval(id);
  }, []);

  if (!serverTime) return null;
  const seconds = Math.max(
    0,
    Math.round((Date.now() - Date.parse(serverTime)) / 1000),
  );
  const fresh = isFresh(serverTime);

  return (
    <span className="inline-flex items-center gap-1.5 text-xs text-muted">
      <span
        aria-hidden
        className={`size-1.5 rounded-full ${
          stale || !fresh ? "bg-warn" : "bg-ok"
        }`}
      />
      {stale
        ? "ติดต่อเซิร์ฟเวอร์ไม่ได้ ข้อมูลอาจไม่ใช่ล่าสุด"
        : `อัปเดตเมื่อ ${seconds} วินาทีที่แล้ว`}
    </span>
  );
}

/**
 * Makes a server-rendered page keep itself current.
 *
 * Polling the light endpoint and re-rendering the page only when something
 * actually changed keeps both costs down: the page's six-or-so database
 * queries run when there is news rather than every five seconds, and the
 * screen still never shows a finished sync as running.
 *
 * This deliberately does not take over the rendering. The tables stay server
 * components; this only decides when they are worth rebuilding.
 */
export function LiveRefresh({
  router,
  initialSignature,
  protectInteractions = false,
}: {
  router: { refresh: () => void };
  /**
   * What the server-rendered page on screen is actually showing.
   *
   * Without it the first poll had nothing to compare against and was only
   * recorded as a baseline, so a change that happened between rendering the
   * page and hydrating it was never picked up: an agent that went offline in
   * that gap, or a run that finished in it, stayed on screen until something
   * else changed - and if nothing else ever changed, indefinitely.
   */
  initialSignature?: string | null;
  protectInteractions?: boolean;
}) {
  const { snapshot, stale } = useLiveStatus();
  const lastSignature = useRef<string | null>(initialSignature ?? null);
  const latestSignature = useRef<string | null>(null);
  const touchingPage = useRef(false);
  const scrolling = useRef(false);
  const [refreshing, startRefresh] = useTransition();

  const refreshWhenIdle = useCallback(() => {
    const next = latestSignature.current;
    if (next === null) return;
    if (lastSignature.current === null) {
      lastSignature.current = next;
      return;
    }
    if (!shouldRefresh(lastSignature.current, next) || refreshing) return;

    if (protectInteractions) {
      const scope = document.querySelector("[data-agent-live-scope]");
      const focus = document.activeElement;
      const editing = focus && scope?.contains(focus) &&
        focus.matches("input:not([type=button]):not([type=submit]), select, textarea, [contenteditable=true], [role=combobox]");
      if (touchingPage.current || scrolling.current || editing ||
        scope?.querySelector("dialog[open], [popover]:popover-open, [data-agent-action-pending=true]")) return;
    }

    lastSignature.current = next;
    startRefresh(() => router.refresh());
  }, [protectInteractions, refreshing, router]);

  useEffect(() => {
    if (!snapshot) return;
    latestSignature.current = liveSignature(snapshot);
    refreshWhenIdle();
  }, [snapshot, refreshWhenIdle]);

  useEffect(() => {
    if (!protectInteractions) return;
    const scope = document.querySelector("[data-agent-live-scope]");
    if (!scope) return;
    let frame = 0;
    let scrollEnd: ReturnType<typeof setTimeout> | undefined;
    const afterInteraction = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(refreshWhenIdle);
    };
    const down = () => { touchingPage.current = true; };
    const up = () => {
      touchingPage.current = false;
      afterInteraction();
    };
    const scroll = () => {
      scrolling.current = true;
      clearTimeout(scrollEnd);
      scrollEnd = setTimeout(() => {
        scrolling.current = false;
        afterInteraction();
      }, 150);
    };
    const forms = new MutationObserver(afterInteraction);
    forms.observe(scope, {
      subtree: true,
      attributes: true,
      attributeFilter: ["open", "data-agent-action-pending"],
    });
    scope.addEventListener("pointerdown", down, true);
    window.addEventListener("pointerup", up, true);
    window.addEventListener("pointercancel", up, true);
    window.addEventListener("blur", up);
    window.addEventListener("scroll", scroll, true);
    scope.addEventListener("focusout", afterInteraction, true);
    scope.addEventListener("toggle", afterInteraction, true);
    return () => {
      cancelAnimationFrame(frame);
      clearTimeout(scrollEnd);
      scrolling.current = false;
      forms.disconnect();
      scope.removeEventListener("pointerdown", down, true);
      window.removeEventListener("pointerup", up, true);
      window.removeEventListener("pointercancel", up, true);
      window.removeEventListener("blur", up);
      window.removeEventListener("scroll", scroll, true);
      scope.removeEventListener("focusout", afterInteraction, true);
      scope.removeEventListener("toggle", afterInteraction, true);
    };
  }, [protectInteractions, refreshWhenIdle]);

  return (
    <LiveIndicator serverTime={snapshot?.serverTime ?? null} stale={stale} />
  );
}
