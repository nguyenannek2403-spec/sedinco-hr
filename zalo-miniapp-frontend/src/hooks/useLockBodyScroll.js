import { useEffect, useLayoutEffect, useState } from "react";

const activeModalStack = [];
const stackListeners = new Set();
const savedScrollPositions = new Map();
const savedPaddingRight = new Map();
let savedWindowScrollY = 0;
let savedRootScrollbarComp = "";

function notifyStackListeners() {
  for (const listener of stackListeners) {
    try {
      listener((v) => v + 1);
    } catch {
      // Bỏ qua lỗi listener
    }
  }
}

export function getActiveModalCount() {
  return activeModalStack.length;
}

function measureRootScrollbarWidth() {
  if (typeof window === "undefined" || typeof document === "undefined") return 0;
  const docEl = document.documentElement;
  if (!docEl) return 0;
  return Math.max(0, Math.round((window.innerWidth || 0) - (docEl.clientWidth || 0)));
}

function lockBackgroundLayers(isFirstModal = false) {
  if (typeof document === "undefined" || typeof window === "undefined") return;
  const docEl = document.documentElement;

  if (isFirstModal) {
    savedWindowScrollY = window.scrollY || docEl.scrollTop || 0;
    const rootScrollbarW = measureRootScrollbarWidth();
    savedRootScrollbarComp = docEl.style.getPropertyValue("--modal-scrollbar-comp") || "";
    docEl.style.setProperty("--modal-scrollbar-comp", rootScrollbarW > 0 ? `${rootScrollbarW}px` : "0px");
  }

  const bgContainers = document.querySelectorAll(
    "#app, #app main, #app [data-scroll-container], #app .overflow-y-auto:not(.modal-scroll-area)"
  );
  bgContainers.forEach((el) => {
    if (!savedScrollPositions.has(el)) {
      savedScrollPositions.set(el, el.scrollTop || 0);
    }
    if (!savedPaddingRight.has(el)) {
      savedPaddingRight.set(el, el.style.paddingRight || "");
      const elScrollbarW = Math.max(0, (el.offsetWidth || 0) - (el.clientWidth || 0));
      if (elScrollbarW > 0) {
        const computedPr = parseFloat(window.getComputedStyle(el).paddingRight || "0") || 0;
        el.style.paddingRight = `${computedPr + elScrollbarW}px`;
      }
    }
    el.classList.add("bg-scroll-locked");
  });

  docEl.classList.add("body-modal-open");
  document.body.classList.add("body-modal-open");
  docEl.style.overflow = "hidden";
  document.body.style.overflow = "hidden";

  const appRoot = document.getElementById("app");
  if (appRoot) {
    appRoot.setAttribute("inert", "");
    appRoot.setAttribute("aria-hidden", "true");
    appRoot.inert = true;
  }
}

function unlockBackgroundLayers() {
  if (typeof document === "undefined" || typeof window === "undefined") return;
  const docEl = document.documentElement;

  docEl.classList.remove("body-modal-open");
  document.body.classList.remove("body-modal-open");
  docEl.style.overflow = "";
  document.body.style.overflow = "";
  if (savedRootScrollbarComp) {
    docEl.style.setProperty("--modal-scrollbar-comp", savedRootScrollbarComp);
  } else {
    docEl.style.removeProperty("--modal-scrollbar-comp");
  }
  savedRootScrollbarComp = "";

  const appRoot = document.getElementById("app");
  if (appRoot) {
    appRoot.removeAttribute("inert");
    appRoot.removeAttribute("aria-hidden");
    appRoot.inert = false;
  }

  for (const [el, prevScrollTop] of savedScrollPositions.entries()) {
    el.classList.remove("bg-scroll-locked");
    if (savedPaddingRight.has(el)) {
      el.style.paddingRight = savedPaddingRight.get(el);
    }
    if (el.scrollTop !== prevScrollTop) {
      el.scrollTop = prevScrollTop;
    }
  }
  savedScrollPositions.clear();
  savedPaddingRight.clear();

  const currentY = window.scrollY || docEl.scrollTop || 0;
  if (currentY !== savedWindowScrollY) {
    try {
      window.scrollTo({ top: savedWindowScrollY, left: 0, behavior: "instant" });
    } catch {
      window.scrollTo(0, savedWindowScrollY);
    }
  }
}

/**
 * Quản lý ngăn xếp Modal lồng nhau + Khóa cuộn đa tầng (document, #app, main, .overflow-y-auto)
 * theo chuẩn tầng --z-modal (60) -> --z-nested-modal (70).
 */
export function useModalStack(isOpen = true, baseZIndex = 60) {
  const [modalId] = useState(() => Symbol("modal"));
  const [, setStackTick] = useState(0);

  useLayoutEffect(() => {
    if (!isOpen) return undefined;
    stackListeners.add(setStackTick);
    return () => {
      stackListeners.delete(setStackTick);
    };
  }, [isOpen]);

  useLayoutEffect(() => {
    if (!isOpen || typeof document === "undefined" || typeof window === "undefined") {
      return undefined;
    }

    const wasEmpty = activeModalStack.length === 0;
    if (!activeModalStack.includes(modalId)) {
      activeModalStack.push(modalId);
    }
    lockBackgroundLayers(wasEmpty);
    notifyStackListeners();

    return () => {
      const idx = activeModalStack.indexOf(modalId);
      if (idx !== -1) {
        activeModalStack.splice(idx, 1);
      }
      if (activeModalStack.length === 0) {
        unlockBackgroundLayers();
      }
      notifyStackListeners();
    };
  }, [isOpen, modalId]);

  const idx = activeModalStack.indexOf(modalId);
  const stackIndex = idx !== -1 ? idx : activeModalStack.length;
  const zIndex =
    stackIndex === 0
      ? baseZIndex
      : Math.min(92, Math.max(baseZIndex, 70 + stackIndex * 5));
  const isTopModal = idx === -1 || idx === activeModalStack.length - 1;

  return { stackIndex, zIndex, isTopModal };
}

export function useLockBodyScroll(isOpen = true, baseZIndex = 60) {
  return useModalStack(isOpen, baseZIndex);
}

export default useLockBodyScroll;
