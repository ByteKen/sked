import { createPortal } from 'react-dom';
import { DotsSixVertical } from '@phosphor-icons/react';
import type { ActiveTaskReorderState } from '@/hooks/useTaskReorderDrag';

interface TaskReorderGhostProps {
  activeDrag: ActiveTaskReorderState | null;
}

/**
 * Floating drag preview pill rendered in a portal while reordering task rows on desktop or touch.
 */
export function TaskReorderGhost({ activeDrag }: TaskReorderGhostProps) {
  if (!activeDrag || typeof document === 'undefined') {
    return null;
  }

  const { sourceTask, pointerX, pointerY, dropIndicator } = activeDrag;
  const maxX = typeof window !== 'undefined' ? window.innerWidth - 260 : pointerX;
  const left = Math.max(12, Math.min(pointerX + 14, maxX));
  const top = Math.max(12, pointerY - 22);

  return createPortal(
    <div
      role="status"
      aria-live="polite"
      data-testid="reorder-drag-ghost"
      style={{ left: `${left}px`, top: `${top}px` }}
      className="pointer-events-none fixed z-[90] flex items-center gap-2 max-w-[248px] px-3 py-2 rounded-xl border border-brand-400/70 dark:border-brand-400/50 bg-white/95 dark:bg-surface-elevated/95 backdrop-blur-md shadow-surface-lg dark:shadow-dark-lg"
    >
      <DotsSixVertical weight="bold" className="w-3.5 h-3.5 text-brand-600 dark:text-brand-400 shrink-0" />
      <span className="text-xs font-semibold text-slate-900 dark:text-slate-100 truncate">
        {sourceTask.name}
      </span>
      <span className="font-mono text-[10px] font-semibold uppercase tracking-wide px-1.5 py-0.5 rounded bg-brand-50 dark:bg-brand-500/15 text-brand-700 dark:text-brand-300 shrink-0">
        {dropIndicator ? 'Move' : sourceTask.isSubtask ? 'Subtask' : sourceTask.hasChildren ? 'Phase' : 'Task'}
      </span>
    </div>,
    document.body,
  );
}
