"use client";
import { Component, type ErrorInfo, type ReactNode } from "react";
import { useHouseRuntime } from "@/house/hooks/useHouseStore";

interface Props {
  children: ReactNode;
  /** Rendered instead of the children when the subtree throws. */
  fallback?: (error: Error, reset: () => void) => ReactNode;
  onError?: (error: Error, info: ErrorInfo) => void;
  onReset?: () => void;
}

interface State {
  error: Error | null;
}

/**
 * Wraps the 3D canvas **only**, so a WebGL or loader failure never takes the workspace chrome —
 * let alone the rest of the app — down with it. Today, Supplies and History keep working because
 * the viewer is a lazily-imported leaf behind this boundary.
 */
export class HouseErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    this.props.onError?.(error, info);
    console.error("[house] viewer subtree failed", error, info.componentStack);
  }

  private readonly reset = (): void => {
    this.props.onReset?.();
    this.setState({ error: null });
  };

  render(): ReactNode {
    const { error } = this.state;
    if (!error) return this.props.children;
    if (this.props.fallback) return this.props.fallback(error, this.reset);
    return (
      <div
        role="alert"
        className="flex h-full flex-col items-start justify-center gap-3 rounded-lg border border-line bg-surface-2 p-6 text-sm text-ink-2"
      >
        <p className="font-medium text-ink">The 3D view could not start.</p>
        <p className="max-w-prose text-ink-2">
          You can still browse rooms, select equipment and open records.
        </p>
        <details><summary className="cursor-pointer">Technical details</summary>
          <p className="mt-1 break-words">{error.message}</p>
        </details>
        <button
          type="button"
          onClick={this.reset}
          className="min-h-8 rounded-md border border-line bg-surface px-3 text-sm font-medium text-ink hover:bg-surface-3"
        >
          Try again
        </button>
      </div>
    );
  }
}

export function HouseCanvasBoundary({ children }: { children: ReactNode }) {
  const { store } = useHouseRuntime();
  return <HouseErrorBoundary
    onError={() => store.setState({ canvasUnavailable: true })}
    onReset={() => store.setState({ canvasUnavailable: false })}
  >{children}</HouseErrorBoundary>;
}
