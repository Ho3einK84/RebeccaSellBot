import { useEffect, useRef } from 'react';

type BackButtonHandler = () => void;
export type BackButtonLayer = 'tab' | 'modal';

interface BackButtonEntry {
  handler: BackButtonHandler;
  layer: BackButtonLayer;
  seq: number;
}

const LAYER_WEIGHT: Record<BackButtonLayer, number> = {
  tab: 1,
  modal: 2,
};

const handlerStack: BackButtonEntry[] = [];
let nextSeq = 0;
let isListenerAttached = false;

function getTopEntry(): BackButtonEntry | undefined {
  if (handlerStack.length === 0) return undefined;
  let best = handlerStack[0]!;
  for (let i = 1; i < handlerStack.length; i++) {
    const candidate = handlerStack[i]!;
    const bestWeight = LAYER_WEIGHT[best.layer];
    const candWeight = LAYER_WEIGHT[candidate.layer];
    if (candWeight > bestWeight || (candWeight === bestWeight && candidate.seq > best.seq)) {
      best = candidate;
    }
  }
  return best;
}

function ensureListenerAttached() {
  if (isListenerAttached) return;
  const backButton = window.Telegram?.WebApp?.BackButton;
  if (!backButton?.onClick) return;

  backButton.onClick(() => {
    const top = getTopEntry();
    if (top) {
      top.handler();
    }
  });
  isListenerAttached = true;
}

function syncTelegramBackButton() {
  ensureListenerAttached();
  const tg = window.Telegram?.WebApp;
  if (!tg?.BackButton) return;

  if (handlerStack.length > 0) {
    tg.BackButton.show();
  } else {
    tg.BackButton.hide();
  }
}

if (typeof window !== 'undefined') {
  ensureListenerAttached();
}

export function useTelegramBackButton(
  handler: BackButtonHandler,
  active: boolean = true,
  layer: BackButtonLayer = 'tab'
) {
  const handlerRef = useRef(handler);
  handlerRef.current = handler;

  useEffect(() => {
    if (!active) return;

    const entry: BackButtonEntry = {
      handler: () => handlerRef.current(),
      layer,
      seq: ++nextSeq,
    };

    handlerStack.push(entry);
    syncTelegramBackButton();

    return () => {
      const idx = handlerStack.indexOf(entry);
      if (idx !== -1) {
        handlerStack.splice(idx, 1);
      }
      syncTelegramBackButton();
    };
  }, [active, layer]);
}
