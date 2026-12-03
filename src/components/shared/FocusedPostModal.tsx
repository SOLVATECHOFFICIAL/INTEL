import React, { useEffect } from 'react';
import { createPortal } from 'react-dom';
import { ArrowLeft, X } from 'lucide-react';
import { useBodyScrollLock } from '../../hooks/useBodyScrollLock';

interface FocusedPostModalProps {
  isOpen: boolean;
  onClose: () => void;
  title?: string;
  subtitle?: string;
  backLabel?: string;
  seeLessLabel?: string;
  showSeeLessHeaderButton?: boolean;
  maxWidthClass?: string;
  children: React.ReactNode;
}

export const FocusedPostModal: React.FC<FocusedPostModalProps> = ({
  isOpen,
  onClose,
  title = 'Post',
  subtitle,
  backLabel = 'Back',
  seeLessLabel = 'See Less',
  showSeeLessHeaderButton = true,
  maxWidthClass = 'max-w-2xl',
  children,
}) => {
  useBodyScrollLock(isOpen);

  useEffect(() => {
    if (!isOpen || typeof window === 'undefined') return;

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      // Let topmost full-screen image lightbox close first on Escape
      if (document.querySelector('[data-testid="fullscreen-lightbox"]')) {
        return;
      }
      event.preventDefault();
      onClose();
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [isOpen, onClose]);

  if (!isOpen || typeof document === 'undefined') {
    return null;
  }

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      aria-label={title}
      data-testid="focused-post-modal"
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          onClose();
        }
      }}
      className="fixed inset-0 z-[65] flex flex-col items-center justify-end bg-[#0B1A2E]/75 backdrop-blur-xs sm:justify-center sm:p-4 md:p-6"
    >
      <div
        onClick={(event) => event.stopPropagation()}
        className={`flex h-full max-h-[100dvh] w-full ${maxWidthClass} flex-col overflow-hidden bg-slate-50 shadow-2xl dark:bg-slate-950 sm:h-auto sm:max-h-[92dvh] sm:rounded-2xl sm:border sm:border-slate-200/80 dark:sm:border-slate-800`}
      >
        {/* Sticky Top Header: Back + Title + See Less + Close */}
        <div className="sticky top-0 z-20 flex min-h-[56px] shrink-0 items-center justify-between gap-2 border-b border-slate-200/90 bg-white/95 px-2.5 py-2 pt-[max(0.5rem,env(safe-area-inset-top))] backdrop-blur-md dark:border-slate-800 dark:bg-slate-900/95 sm:px-4 sm:pt-2">
          <div className="flex min-w-0 items-center gap-1.5 sm:gap-2.5">
            <button
              type="button"
              onClick={onClose}
              className="inline-flex min-h-[44px] items-center gap-1.5 rounded-xl px-2.5 py-2 text-sm font-semibold text-slate-700 transition-colors hover:bg-slate-100 hover:text-[#0B1A2E] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1E88E5] dark:text-slate-200 dark:hover:bg-slate-800 dark:hover:text-white"
            >
              <ArrowLeft className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span>{backLabel}</span>
            </button>
            <div className="min-w-0">
              <h2 className="truncate text-sm font-bold text-[#0B1A2E] dark:text-slate-100 sm:text-base">
                {title}
              </h2>
              {subtitle && (
                <p className="truncate text-[11px] font-medium text-slate-500 dark:text-slate-400">
                  {subtitle}
                </p>
              )}
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            {showSeeLessHeaderButton && (
              <button
                type="button"
                onClick={onClose}
                className="inline-flex min-h-[40px] items-center rounded-xl border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-100 hover:text-[#0B1A2E] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1E88E5] dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700 dark:hover:text-white"
              >
                {seeLessLabel}
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              aria-label={`Close ${title}`}
              className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-xl text-slate-500 transition-colors hover:bg-slate-100 hover:text-[#0B1A2E] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1E88E5] dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-white"
            >
              <X className="h-5 w-5" aria-hidden="true" />
            </button>
          </div>
        </div>

        {/* Dedicated Internal Scroll Area */}
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-3 pb-[max(1.5rem,env(safe-area-inset-bottom))] sm:p-5">
          {children}
        </div>
      </div>
    </div>,
    document.body
  );
};
