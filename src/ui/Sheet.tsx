"use client";

import { Dialog as RadixDialog } from "radix-ui";
import { X } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { useOverlayContainer } from "./OverlayContainer";
import { cn } from "./cn";
import { IconButton } from "./IconButton";
import { dialogOverlay } from "./Dialog";

export type SheetSide = "right" | "bottom";

export interface SheetProps {
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  onOpenAutoFocus?: (event: Event) => void;
  onCloseAutoFocus?: (event: Event) => void;
  trigger?: ReactNode;
  title: ReactNode;
  titleAs?: "h1" | "h2";
  description?: ReactNode;
  children?: ReactNode;
  footer?: ReactNode;
  /** `bottom` is the phone default; `right` suits desktop inspectors. */
  side?: SheetSide;
  className?: string;
  /** Preserve the body subtree while the modal itself closes normally. */
  keepMounted?: boolean;
  /** Record routes already own a PageScroll; ordinary sheets scroll their body. */
  scrollBody?: boolean;
  returnFocusRef?: RefObject<HTMLElement | null>;
}

/**
 * An edge-anchored panel built on the same Radix Dialog as `Dialog`, so it
 * gets identical focus and Escape behaviour.
 *
 * Use `side="bottom"` for phone flows (instructions, completion, photos) — the
 * sheet reaches at most 88 % of the dynamic viewport height and keeps a safe
 * area inset for the home indicator. `side="right"` is the desktop inspector.
 */
export function Sheet({
  open,
  onOpenChange,
  onOpenAutoFocus,
  onCloseAutoFocus,
  trigger,
  title,
  titleAs: TitleHeading = "h2",
  description,
  children,
  footer,
  side = "bottom",
  className,
  keepMounted = false,
  scrollBody = true,
  returnFocusRef,
}: SheetProps) {
  const contentRef = useRef<HTMLDivElement>(null);
  const bodyEvents=useRef(new WeakSet<Event>());
  const container = useOverlayContainer(contentRef);
  const previousFocus = useRef<HTMLElement | null>(null);
  const parkingRef = useRef<HTMLDivElement | null>(null);
  const bodyHostRef = useRef<HTMLDivElement | null>(null);
  const [bodyHost, setBodyHost] = useState<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!keepMounted || !bodyHost) return;
    // Retained bodies are React portals outside Radix Overlay's onWheelCapture path. Its
    // document-level RemoveScroll listener therefore misses the allowed-event queue entry and
    // can cancel wheel input despite the body being a DOM descendant of Content. Stop bubbling
    // before that listener; the body itself remains scrollable and contains overscroll.
    const allowRetainedBodyWheel = (event: WheelEvent) => event.stopPropagation();
    bodyHost.addEventListener("wheel", allowRetainedBodyWheel, { passive: true });
    return () => bodyHost.removeEventListener("wheel", allowRetainedBodyWheel);
  }, [bodyHost, keepMounted]);
  const park = useCallback((node: HTMLDivElement | null) => {
    parkingRef.current = node;
    if (node && !bodyHostRef.current) {
      const host = document.createElement("div");
      host.style.display = "contents";
      bodyHostRef.current = host;
      node.appendChild(host);
      setBodyHost(host);
    }
  }, []);
  const mountBody = useCallback((slot: HTMLDivElement | null) => {
    const host = bodyHostRef.current;
    if (!host) return;
    // Move the stable portal target before Radix removes its content. React state stays mounted,
    // while the closed modal's focus scope, dismissable layer and scroll lock really unmount.
    (slot ?? parkingRef.current)?.appendChild(host);
  }, []);
  const body = <div style={{display:"contents"}} onPointerDownCapture={event=>bodyEvents.current.add(event.nativeEvent)} onFocusCapture={event=>bodyEvents.current.add(event.nativeEvent)}>
    {children ? <div className={cn("min-h-0 flex-1 overscroll-contain px-4 py-4 text-sm leading-6 text-ink-2 sm:px-5", scrollBody ? "overflow-y-auto" : "overflow-clip")}>{children}</div> : null}
    {footer ? <div className="flex flex-wrap items-center justify-end gap-2 border-t border-line bg-surface-2 px-4 py-3">{footer}</div> : null}
  </div>;
  return (
    <RadixDialog.Root open={open} onOpenChange={onOpenChange}>
      {keepMounted ? <div ref={park} hidden inert aria-hidden="true" /> : null}
      {trigger ? <RadixDialog.Trigger asChild>{trigger}</RadixDialog.Trigger> : null}
      <RadixDialog.Portal container={container}>
        <RadixDialog.Overlay className={dialogOverlay} />
        <RadixDialog.Content
          ref={contentRef}
          onInteractOutside={event=>{
            // The retained body has a stable React portal outside Content. Include its React
            // descendants (such as Select popovers) in Radix's inside-interaction boundary.
            const original=event.detail.originalEvent;
            if(bodyEvents.current.has(original) || (original.target instanceof Node && bodyHostRef.current?.contains(original.target)))event.preventDefault();
          }}
          onOpenAutoFocus={event => {
            previousFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
            onOpenAutoFocus?.(event);
          }}
          onCloseAutoFocus={event => {
            onCloseAutoFocus?.(event);
            if (event.defaultPrevented) return;
            // A second record or picker can already own focus by the time the exit animation
            // finishes. Moving focus to the old opener would dismiss the new picker.
            if (document.activeElement?.closest('[data-vh-select-popup], [role="dialog"][data-state="open"]')) {
              event.preventDefault();
              return;
            }
            const target = returnFocusRef?.current ?? previousFocus.current;
            if (target?.isConnected) { event.preventDefault(); target.focus(); }
          }}
          className={cn(
            "fixed z-50 flex flex-col border-line bg-surface shadow-overlay",
            // Retained records scroll inside their own page. Focus restoration must never scroll
            // the sheet itself, which would carry its fixed-height header and Close out of reach.
            scrollBody ? "overflow-hidden" : "overflow-clip",
            side === "bottom" && [
              "inset-x-0 bottom-0 max-h-[88dvh] rounded-t-xl border-t",
              "pb-[env(safe-area-inset-bottom)]",
              "data-[state=open]:animate-[vh-slide-up_220ms_var(--vh-ease-out)]",
              "data-[state=closed]:animate-[vh-slide-down_160ms_var(--vh-ease)]",
            ],
            side === "right" && [
              "inset-y-0 right-0 w-[min(28rem,100vw)] border-l",
              "pr-[env(safe-area-inset-right)]",
              "data-[state=open]:animate-[vh-slide-from-right_220ms_var(--vh-ease-out)]",
              "data-[state=closed]:animate-[vh-slide-to-right_160ms_var(--vh-ease)]",
            ],
            className,
          )}
        >
          {side === "bottom" ? (
            <div
              aria-hidden="true"
              className="mx-auto mt-2 h-1 w-10 shrink-0 rounded-full bg-line-strong"
            />
          ) : null}
          <div className="flex items-start gap-3 border-b border-line px-4 py-3.5 sm:px-5">
            <div className="min-w-0 flex-1">
              <RadixDialog.Title asChild>
                <TitleHeading className="text-base font-semibold tracking-[-0.01em] text-ink">
                  {title}
                </TitleHeading>
              </RadixDialog.Title>
              {description ? (
                <RadixDialog.Description className="mt-1 text-sm leading-6 text-ink-2">
                  {description}
                </RadixDialog.Description>
              ) : null}
            </div>
            <RadixDialog.Close asChild>
              <IconButton
                label="Close"
                size="sm"
                icon={<X aria-hidden="true" />}
                className="-mr-1.5 -mt-1"
              />
            </RadixDialog.Close>
          </div>
          {keepMounted ? <div ref={mountBody} style={{display:"contents"}} /> : body}
        </RadixDialog.Content>
      </RadixDialog.Portal>
      {keepMounted && bodyHost ? createPortal(body, bodyHost) : null}
    </RadixDialog.Root>
  );
}

export const SheetClose = RadixDialog.Close;
