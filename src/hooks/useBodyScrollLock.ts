import { useEffect } from 'react';

let activeScrollLockCount = 0;
let prevBodyOverflow = '';
let prevHtmlOverflow = '';
let prevBodyOverscroll = '';
let prevHtmlOverscroll = '';

function acquireDocumentScrollLock() {
  if (typeof document === 'undefined') return;
  if (activeScrollLockCount === 0) {
    prevBodyOverflow = document.body.style.overflow;
    prevHtmlOverflow = document.documentElement.style.overflow;
    prevBodyOverscroll = document.body.style.overscrollBehavior;
    prevHtmlOverscroll = document.documentElement.style.overscrollBehavior;

    document.body.style.overflow = 'hidden';
    document.documentElement.style.overflow = 'hidden';
    document.body.style.overscrollBehavior = 'none';
    document.documentElement.style.overscrollBehavior = 'none';
  }
  activeScrollLockCount += 1;
}

function releaseDocumentScrollLock() {
  if (typeof document === 'undefined') return;
  activeScrollLockCount = Math.max(0, activeScrollLockCount - 1);
  if (activeScrollLockCount === 0) {
    document.body.style.overflow = prevBodyOverflow;
    document.documentElement.style.overflow = prevHtmlOverflow;
    document.body.style.overscrollBehavior = prevBodyOverscroll;
    document.documentElement.style.overscrollBehavior = prevHtmlOverscroll;
  }
}

export function useBodyScrollLock(locked: boolean): void {
  useEffect(() => {
    if (!locked) return;
    acquireDocumentScrollLock();
    return () => {
      releaseDocumentScrollLock();
    };
  }, [locked]);
}
