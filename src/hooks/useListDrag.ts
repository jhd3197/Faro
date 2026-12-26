import { useCallback, useEffect, useRef, useState, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from "react";
import type { Drop, RowKey } from "@/lib/serverTree";

/** How far the pointer moves before a press becomes a drag. */
const THRESHOLD = 5;
/** Within this many px of the list's top or bottom edge it scrolls. */
const EDGE = 28;

export interface ListDrag {
  /** The rows being moved, in list order. */
  carried: RowKey[];
  /** Where they would land right now; null = nowhere. */
  drop: Drop | null;
}

interface Press {
  key: RowKey;
  pointerId: number;
  /** The scrolling list. It holds the pointer: a row can be redrawn mid-drag. */
  box: HTMLElement;
  startX: number;
  startY: number;
  x: number;
  y: number;
  carried?: RowKey[];
  userSelect: string;
}

const sameDrop = (a: Drop | null, b: Drop | null) =>
  a === b ||
  (!!a && !!b && a.into === b.into && a.before === b.before && a.onto === b.onto && a.gap === b.gap && a.depth === b.depth);

/**
 * Dragging rows in the compact server list, one or many. Pointer events, for
 * the same reason as useRailDrag: Tauri's file-drop handler on Windows
 * swallows the HTML5 drag events, and it has to stay on for dropped files.
 */
export function useListDrag(options: {
  /** The rows a drag that starts on this one takes along. */
  lift: (key: RowKey) => RowKey[];
  /** Where the carried rows would land if let go at this point. */
  aim: (x: number, y: number, carried: readonly RowKey[]) => Drop | null;
  /** The drag is over. `drop` is null when it was cancelled or missed. */
  onEnd: (carried: RowKey[], drop: Drop | null) => void;
}) {
  const latest = useRef(options);
  latest.current = options;
  const [drag, setDrag] = useState<ListDrag | null>(null);
  const press = useRef<Press | null>(null);
  const ghost = useRef<HTMLElement | null>(null);
  const skipClick = useRef(false);

  const place = useCallback(() => {
    const p = press.current;
    if (p && ghost.current) ghost.current.style.transform = `translate(${p.x + 14}px, ${p.y + 12}px)`;
  }, []);
  /** The label that follows the pointer. Moved here, without a render. */
  const ghostRef = useCallback((el: HTMLElement | null) => {
    ghost.current = el;
    place();
  }, [place]);

  useEffect(() => {
    let frame = 0;
    const aim = (p: Press) => latest.current.aim(p.x, p.y, p.carried!);
    const show = (p: Press) => {
      const drop = aim(p);
      setDrag((d) => (d && sameDrop(d.drop, drop) ? d : { carried: p.carried!, drop }));
    };
    // Every frame, not only when the pointer moves: a list that scrolls or a
    // folder that opens puts another row under a pointer that stays still.
    const follow = (last: number) => {
      frame = requestAnimationFrame((now) => {
        const p = press.current;
        if (!p?.carried) return;
        const r = p.box.getBoundingClientRect();
        if (p.x >= r.left && p.x <= r.right) {
          const above = r.top + EDGE - p.y;
          const below = p.y - (r.bottom - EDGE);
          const speed = above > 0 && above < EDGE * 2.5 ? -Math.min(9, above / 3) : below > 0 && below < EDGE * 2.5 ? Math.min(9, below / 3) : 0;
          if (speed) p.box.scrollTop += (speed * Math.min(50, now - last)) / 16;
        }
        show(p);
        follow(now);
      });
    };
    const finish = (commit: boolean) => {
      const p = press.current;
      if (!p) return;
      const drop = commit && p.carried ? aim(p) : null;
      press.current = null;
      cancelAnimationFrame(frame);
      if (!p.carried) return;
      if (p.box.hasPointerCapture(p.pointerId)) p.box.releasePointerCapture(p.pointerId);
      document.body.style.userSelect = p.userSelect;
      skipClick.current = true;
      setDrag(null);
      latest.current.onEnd(p.carried, drop);
    };
    const onMove = (e: PointerEvent) => {
      const p = press.current;
      if (!p || e.pointerId !== p.pointerId) return;
      p.x = e.clientX;
      p.y = e.clientY;
      if (!p.carried) {
        if (Math.hypot(p.x - p.startX, p.y - p.startY) < THRESHOLD) return;
        p.carried = latest.current.lift(p.key);
        p.box.setPointerCapture(p.pointerId);
        document.body.style.userSelect = "none";
        follow(performance.now());
      }
      e.preventDefault();
      place();
      show(p);
    };
    const onUp = (e: PointerEvent) => {
      const p = press.current;
      if (!p || e.pointerId !== p.pointerId) return;
      p.x = e.clientX;
      p.y = e.clientY;
      finish(true);
    };
    const cancel = () => finish(false);
    const onPointerCancel = (e: PointerEvent) => {
      if (e.pointerId === press.current?.pointerId) cancel();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || !press.current?.carried) return;
      e.preventDefault();
      e.stopPropagation();
      cancel();
    };
    const onDown = () => { skipClick.current = false; };
    window.addEventListener("pointerdown", onDown, true);
    window.addEventListener("pointermove", onMove, { passive: false });
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onPointerCancel);
    window.addEventListener("blur", cancel);
    window.addEventListener("keydown", onKey, true);
    return () => {
      cancel();
      window.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onPointerCancel);
      window.removeEventListener("blur", cancel);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [place]);

  /** A press on a row. Touch is left alone, so a finger still scrolls. */
  const start = (e: ReactPointerEvent<HTMLElement>, key: RowKey) => {
    if (e.button !== 0 || !e.isPrimary || e.pointerType === "touch" || press.current) return;
    press.current = {
      key,
      pointerId: e.pointerId,
      box: e.currentTarget,
      startX: e.clientX,
      startY: e.clientY,
      x: e.clientX,
      y: e.clientY,
      userSelect: document.body.style.userSelect,
    };
  };
  /** The click that follows letting go is part of the drag. */
  const onClickCapture = (e: ReactMouseEvent) => {
    if (!skipClick.current) return;
    skipClick.current = false;
    e.preventDefault();
    e.stopPropagation();
  };
  return { drag, start, onClickCapture, ghostRef };
}
