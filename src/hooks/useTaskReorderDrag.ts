import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { findAdjacentSiblingTarget, type ReorderPlacement } from '@/domain/taskTree';
import type { FlatTask } from '@/types';

const TOUCH_HOLD_MS = 260;
const TOUCH_HOLD_CANCEL_MOVE_PX = 8;
const MOUSE_DRAG_THRESHOLD_PX = 5;
const AUTO_SCROLL_EDGE_PX = 44;
const AUTO_SCROLL_MAX_SPEED_PX = 12;

export interface ReorderDropIndicator {
  /** Visible row task ID where the insertion line should render (may be a last descendant for expanded parents). */
  visualRowTaskId: number;
  /** Logical sibling task ID passed to `onReorderTask`. */
  targetTaskId: number;
  placement: ReorderPlacement;
}

export interface ActiveTaskReorderState {
  sourceTask: FlatTask;
  pointerX: number;
  pointerY: number;
  dropIndicator: ReorderDropIndicator | null;
}

interface InternalDragSession {
  sourceTask: FlatTask;
  pointerId: number;
  pointerType: string;
  startClientX: number;
  startClientY: number;
  lastClientX: number;
  lastClientY: number;
  active: boolean;
  dropIndicator: ReorderDropIndicator | null;
}

interface SiblingBand {
  siblingTaskId: number;
  firstVisualTaskId: number;
  lastVisualTaskId: number;
  top: number;
  bottom: number;
}

function isInteractiveElement(target: EventTarget | null, stopAt: Element | null): boolean {
  let el = target instanceof Element ? target : null;
  while (el && el !== stopAt) {
    if (el.hasAttribute('data-reorder-handle')) {
      return false;
    }
    const tag = el.tagName;
    if (tag === 'BUTTON' || tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA' || tag === 'A') {
      return true;
    }
    el = el.parentElement;
  }
  return false;
}

function computeSiblingBands(
  container: HTMLElement,
  visibleTasks: readonly FlatTask[],
  sourceTask: FlatTask,
): SiblingBand[] {
  const parentKey = sourceTask.parentId ?? null;
  const sourceLevel = sourceTask.level;
  const bands: SiblingBand[] = [];

  for (let i = 0; i < visibleTasks.length; i += 1) {
    const task = visibleTasks[i]!;
    if ((task.parentId ?? null) !== parentKey) continue;

    // Collect contiguous visible descendants belonging to this sibling so dropping
    // "after" an expanded parent lands cleanly below its last visible subtask.
    let lastIdx = i;
    for (let j = i + 1; j < visibleTasks.length; j += 1) {
      if (visibleTasks[j]!.level > sourceLevel) {
        lastIdx = j;
      } else {
        break;
      }
    }

    const firstEl = container.querySelector<HTMLElement>(`[data-reorder-task-id="${task.id}"]`);
    const lastTask = visibleTasks[lastIdx]!;
    const lastEl =
      lastIdx === i
        ? firstEl
        : container.querySelector<HTMLElement>(`[data-reorder-task-id="${lastTask.id}"]`);

    if (!firstEl) continue;
    const firstRect = firstEl.getBoundingClientRect();
    const lastRect = lastEl ? lastEl.getBoundingClientRect() : firstRect;

    bands.push({
      siblingTaskId: task.id,
      firstVisualTaskId: task.id,
      lastVisualTaskId: lastTask.id,
      top: firstRect.top,
      bottom: Math.max(firstRect.bottom, lastRect.bottom),
    });
  }

  return bands;
}

function resolveDropIndicatorForPointer(
  container: HTMLElement,
  visibleTasks: readonly FlatTask[],
  sourceTask: FlatTask,
  clientY: number,
): ReorderDropIndicator | null {
  const bands = computeSiblingBands(container, visibleTasks, sourceTask);
  if (bands.length < 2) return null;

  const sourceBandIdx = bands.findIndex((b) => b.siblingTaskId === sourceTask.id);
  if (sourceBandIdx === -1) return null;

  // Determine insertion slot index in [0 .. bands.length] using each sibling band's vertical midpoint
  let slotIdx = bands.length;
  for (let i = 0; i < bands.length; i += 1) {
    const band = bands[i]!;
    const midpoint = (band.top + band.bottom) / 2;
    if (clientY < midpoint) {
      slotIdx = i;
      break;
    }
  }

  // Dropping immediately before or after the dragged item's own slot is a no-op
  if (slotIdx === sourceBandIdx || slotIdx === sourceBandIdx + 1) {
    return null;
  }

  if (slotIdx === 0) {
    const first = bands[0]!;
    return {
      visualRowTaskId: first.firstVisualTaskId,
      targetTaskId: first.siblingTaskId,
      placement: 'before',
    };
  }

  if (slotIdx === bands.length) {
    const last = bands[bands.length - 1]!;
    return {
      visualRowTaskId: last.lastVisualTaskId,
      targetTaskId: last.siblingTaskId,
      placement: 'after',
    };
  }

  // When moving upward, anchor to the upper edge of the band below the slot;
  // when moving downward, anchor to the bottom edge of the band above the slot (after its subtasks).
  if (slotIdx < sourceBandIdx) {
    const targetBand = bands[slotIdx]!;
    return {
      visualRowTaskId: targetBand.firstVisualTaskId,
      targetTaskId: targetBand.siblingTaskId,
      placement: 'before',
    };
  }

  const prevBand = bands[slotIdx - 1]!;
  return {
    visualRowTaskId: prevBand.lastVisualTaskId,
    targetTaskId: prevBand.siblingTaskId,
    placement: 'after',
  };
}

export interface UseTaskReorderDragOptions {
  enabled: boolean;
  visibleTasks: readonly FlatTask[];
  containerRef: RefObject<HTMLElement | null>;
  onReorderTask?: (sourceTaskId: number, targetTaskId: number, placement: ReorderPlacement) => void;
}

/**
 * Cross-platform vertical drag-to-reorder engine for hierarchical task lists:
 * - Mouse/pen: crisp drag after a 5px vertical move threshold (click & double-click stay intact).
 * - Touch: 260ms stationary hold-to-drag with haptic feedback so normal mobile scrolling never conflicts.
 * - Edge auto-scroll + Escape / multi-touch cancel + sibling-scoped drop indicator.
 */
export function useTaskReorderDrag({
  enabled,
  visibleTasks,
  containerRef,
  onReorderTask,
}: UseTaskReorderDragOptions) {
  const [activeDrag, setActiveDrag] = useState<ActiveTaskReorderState | null>(null);
  const [isSessionOpen, setIsSessionOpen] = useState(false);

  const sessionRef = useRef<InternalDragSession | null>(null);
  const holdTimerRef = useRef<number | null>(null);
  const autoScrollRafRef = useRef<number | null>(null);
  const suppressClickTaskIdRef = useRef<number | null>(null);

  const visibleTasksRef = useRef(visibleTasks);
  const onReorderRef = useRef(onReorderTask);

  useEffect(() => {
    visibleTasksRef.current = visibleTasks;
  }, [visibleTasks]);

  useEffect(() => {
    onReorderRef.current = onReorderTask;
  }, [onReorderTask]);

  const stopTimers = useCallback(() => {
    if (holdTimerRef.current !== null) {
      window.clearTimeout(holdTimerRef.current);
      holdTimerRef.current = null;
    }
    if (autoScrollRafRef.current !== null) {
      window.cancelAnimationFrame(autoScrollRafRef.current);
      autoScrollRafRef.current = null;
    }
  }, []);

  const cancelDrag = useCallback(() => {
    stopTimers();
    sessionRef.current = null;
    setIsSessionOpen(false);
    setActiveDrag(null);
  }, [stopTimers]);

  const syncDropTarget = useCallback(
    (clientX: number, clientY: number) => {
      const curr = sessionRef.current;
      const container = containerRef.current;
      if (!curr || !curr.active || !container) return;

      curr.lastClientX = clientX;
      curr.lastClientY = clientY;
      const nextIndicator = resolveDropIndicatorForPointer(
        container,
        visibleTasksRef.current,
        curr.sourceTask,
        clientY,
      );
      curr.dropIndicator = nextIndicator;
      setActiveDrag({
        sourceTask: curr.sourceTask,
        pointerX: clientX,
        pointerY: clientY,
        dropIndicator: nextIndicator,
      });
    },
    [containerRef],
  );

  // Body cursor & text-selection lock only while actively dragging
  const isActivelyDragging = activeDrag !== null;
  useEffect(() => {
    if (!isActivelyDragging) return;
    const prevCursor = document.body.style.cursor;
    const prevSelect = document.body.style.userSelect;
    document.body.style.cursor = 'grabbing';
    document.body.style.userSelect = 'none';
    return () => {
      document.body.style.cursor = prevCursor;
      document.body.style.userSelect = prevSelect;
    };
  }, [isActivelyDragging]);

  // Smooth edge auto-scrolling when dragging near top or bottom of the list viewport
  useEffect(() => {
    if (!isActivelyDragging) return;

    const tick = () => {
      const curr = sessionRef.current;
      const container = containerRef.current;
      if (!curr || !curr.active || !container) {
        autoScrollRafRef.current = null;
        return;
      }

      const rect = container.getBoundingClientRect();
      let delta = 0;
      if (curr.lastClientY < rect.top + AUTO_SCROLL_EDGE_PX) {
        const ratio = Math.min(
          1,
          (rect.top + AUTO_SCROLL_EDGE_PX - curr.lastClientY) / AUTO_SCROLL_EDGE_PX,
        );
        delta = -Math.ceil(ratio * AUTO_SCROLL_MAX_SPEED_PX);
      } else if (curr.lastClientY > rect.bottom - AUTO_SCROLL_EDGE_PX) {
        const ratio = Math.min(
          1,
          (curr.lastClientY - (rect.bottom - AUTO_SCROLL_EDGE_PX)) / AUTO_SCROLL_EDGE_PX,
        );
        delta = Math.ceil(ratio * AUTO_SCROLL_MAX_SPEED_PX);
      }

      if (delta !== 0) {
        const prevScroll = container.scrollTop;
        container.scrollTop += delta;
        if (container.scrollTop !== prevScroll) {
          syncDropTarget(curr.lastClientX, curr.lastClientY);
        }
      }

      autoScrollRafRef.current = window.requestAnimationFrame(tick);
    };

    autoScrollRafRef.current = window.requestAnimationFrame(tick);
    return () => {
      if (autoScrollRafRef.current !== null) {
        window.cancelAnimationFrame(autoScrollRafRef.current);
        autoScrollRafRef.current = null;
      }
    };
  }, [isActivelyDragging, containerRef, syncDropTarget]);

  useEffect(() => {
    if (!isSessionOpen) return;

    const handlePointerMove = (e: PointerEvent) => {
      const curr = sessionRef.current;
      if (!curr) return;
      if (curr.pointerId !== 0 && e.pointerId !== 0 && e.pointerId !== curr.pointerId) return;

      const dx = e.clientX - curr.startClientX;
      const dy = e.clientY - curr.startClientY;

      if (curr.pointerType === 'touch' && !curr.active) {
        if (Math.hypot(dx, dy) > TOUCH_HOLD_CANCEL_MOVE_PX) {
          cancelDrag();
        }
        return;
      }

      if (!curr.active) {
        if (Math.abs(dy) < MOUSE_DRAG_THRESHOLD_PX) return;
        curr.active = true;
      }

      syncDropTarget(e.clientX, e.clientY);
    };

    const handleTouchMove = (e: TouchEvent) => {
      const curr = sessionRef.current;
      if (!curr) return;
      if (e.touches.length >= 2) {
        cancelDrag();
        return;
      }
      if (curr.active && curr.pointerType === 'touch') {
        e.preventDefault();
      }
    };

    const handleTouchStart = (e: TouchEvent) => {
      if (e.touches.length >= 2) {
        cancelDrag();
      }
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        cancelDrag();
      }
    };

    const handleContextMenu = (e: MouseEvent) => {
      if (sessionRef.current?.pointerType === 'touch') {
        e.preventDefault();
      }
    };

    const handlePointerUp = (e: PointerEvent) => {
      const curr = sessionRef.current;
      if (!curr) return;
      if (curr.pointerId !== 0 && e.pointerId !== 0 && e.pointerId !== curr.pointerId) return;

      const wasActive = curr.active;
      const sourceId = curr.sourceTask.id;
      const finalDrop = curr.dropIndicator;

      stopTimers();
      sessionRef.current = null;
      setIsSessionOpen(false);
      setActiveDrag(null);

      if (!wasActive) return;

      suppressClickTaskIdRef.current = sourceId;
      window.setTimeout(() => {
        if (suppressClickTaskIdRef.current === sourceId) {
          suppressClickTaskIdRef.current = null;
        }
      }, 140);

      if (finalDrop) {
        onReorderRef.current?.(sourceId, finalDrop.targetTaskId, finalDrop.placement);
      }
    };

    window.addEventListener('pointermove', handlePointerMove);
    window.addEventListener('pointerup', handlePointerUp);
    window.addEventListener('pointercancel', cancelDrag);
    window.addEventListener('touchstart', handleTouchStart, { passive: true });
    window.addEventListener('touchmove', handleTouchMove, { passive: false });
    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('contextmenu', handleContextMenu);

    return () => {
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('pointerup', handlePointerUp);
      window.removeEventListener('pointercancel', cancelDrag);
      window.removeEventListener('touchstart', handleTouchStart);
      window.removeEventListener('touchmove', handleTouchMove);
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('contextmenu', handleContextMenu);
    };
  }, [isSessionOpen, cancelDrag, stopTimers, syncDropTarget]);

  useEffect(() => () => stopTimers(), [stopTimers]);

  const startRowDrag = useCallback(
    (e: React.PointerEvent, task: FlatTask) => {
      if (!enabled || !onReorderRef.current) return;
      if (e.button !== 0 && e.pointerType !== 'touch') return;
      if (e.pointerType === 'touch' && e.isPrimary === false) return;
      if (isInteractiveElement(e.target, e.currentTarget)) return;

      // Only allow starting a drag if this task actually has at least one visible sibling
      const parentKey = task.parentId ?? null;
      const siblingCount = visibleTasksRef.current.filter(
        (t) => (t.parentId ?? null) === parentKey,
      ).length;
      if (siblingCount < 2) return;

      stopTimers();

      const pointerType = e.pointerType || 'mouse';
      const initial: InternalDragSession = {
        sourceTask: task,
        pointerId: e.pointerId ?? 0,
        pointerType,
        startClientX: e.clientX,
        startClientY: e.clientY,
        lastClientX: e.clientX,
        lastClientY: e.clientY,
        active: false,
        dropIndicator: null,
      };
      sessionRef.current = initial;
      setIsSessionOpen(true);

      // Mobile/touch requires a 260ms stationary hold so normal vertical scrolling stays effortless
      if (pointerType === 'touch') {
        holdTimerRef.current = window.setTimeout(() => {
          const curr = sessionRef.current;
          if (!curr || curr.sourceTask.id !== task.id) return;
          if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
            navigator.vibrate(12);
          }
          curr.active = true;
          syncDropTarget(curr.lastClientX, curr.lastClientY);
        }, TOUCH_HOLD_MS);
      }
    },
    [enabled, stopTimers, syncDropTarget],
  );

  const shouldSuppressClick = useCallback((taskId: number): boolean => {
    if (suppressClickTaskIdRef.current === taskId) {
      suppressClickTaskIdRef.current = null;
      return true;
    }
    return false;
  }, []);

  const siblingCountByParent = useMemo(() => {
    const counts = new Map<number | null, number>();
    for (const t of visibleTasks) {
      const key = t.parentId ?? null;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return counts;
  }, [visibleTasks]);

  const draggedSubtreeIds = useMemo(() => {
    const ids = new Set<number>();
    if (!activeDrag) return ids;
    const sourceId = activeDrag.sourceTask.id;
    const sourceLevel = activeDrag.sourceTask.level;
    let capturing = false;
    for (const t of visibleTasks) {
      if (t.id === sourceId) {
        ids.add(t.id);
        capturing = true;
      } else if (capturing) {
        if (t.level > sourceLevel) {
          ids.add(t.id);
        } else {
          break;
        }
      }
    }
    return ids;
  }, [activeDrag, visibleTasks]);

  const canReorderTask = useCallback(
    (task: FlatTask): boolean =>
      enabled && Boolean(onReorderTask) && (siblingCountByParent.get(task.parentId ?? null) ?? 0) >= 2,
    [enabled, onReorderTask, siblingCountByParent],
  );

  const isTaskDragged = useCallback(
    (taskId: number): boolean => draggedSubtreeIds.has(taskId),
    [draggedSubtreeIds],
  );

  const handleKeyboardReorder = useCallback(
    (taskId: number, direction: 'up' | 'down') => {
      if (!enabled || !onReorderRef.current) return;
      const target = findAdjacentSiblingTarget(visibleTasksRef.current, taskId, direction);
      if (target) {
        onReorderRef.current(taskId, target.targetTaskId, target.placement);
      }
    },
    [enabled],
  );

  return {
    activeDrag,
    startRowDrag,
    shouldSuppressClick,
    canReorderTask,
    isTaskDragged,
    handleKeyboardReorder,
    cancelDrag,
  };
}
