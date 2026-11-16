import * as React from "react";

export type ToastPresentation = "standard" | "dictation-error";

export interface TechnicalErrorDetailsData {
  provider?: string;
  status?: number;
  exceptionType?: string;
  requestId?: string;
  underlyingError?: string;
  /** What the provider itself said (sanitized; providerHttpErrors.js). */
  providerMessage?: string;
  /** How many times the request was sent, when more than once. */
  attempts?: number;
  /** How long the provider asked to wait, in ms, when it said. */
  retryAfterMs?: number;
}

export interface ToastActionConfig {
  label: string;
  icon?: "retry" | "transcript" | "settings" | "copy" | "history";
  onClick: () => void | boolean | Promise<void | boolean>;
  feedback?: { successLabel: string; failureLabel: string };
  dismissOnClick?: boolean;
  /** Shown as its icon alone, after the labelled actions; the label becomes its accessible name. */
  iconOnly?: boolean;
}

export interface ToastProps {
  id?: string;
  /** A stable name for the log ("dictionarySuggested"); the log never carries a toast's text. */
  kind?: string;
  /**
   * With `kind`: a toast with the same kind and key while one is on screen shows
   * once, and the one showing starts its time again.
   */
  dedupeKey?: string;
  title?: string;
  description?: string;
  descriptionHotkey?: string;
  secondaryDescription?: string;
  copyCommand?: string;
  technicalDetails?: TechnicalErrorDetailsData;
  actions?: ToastActionConfig[];
  presentation?: ToastPresentation;
  variant?: "default" | "destructive" | "success";
  duration?: number;
  onClose?: () => void;
  /**
   * Called once when the toast goes away, however it went: timed out, closed,
   * dismissed, or replaced by a newer dictation error.
   */
  onSettled?: () => void;
  /** The same moment as `onSettled`; the dictation error card's kept recording is released on it. */
  onRemoved?: () => void;
  dismissible?: boolean;
}

export interface ToastContextType {
  toast: (props: Omit<ToastProps, "id">) => string;
  dismiss: (id?: string) => void;
  toastCount: number;
  dictationErrorActionCount: number;
  dismissByPresentation: (presentation: ToastPresentation) => void;
}

export const ToastContext = React.createContext<ToastContextType | undefined>(undefined);

export const useToast = () => {
  const context = React.useContext(ToastContext);
  if (!context) {
    throw new Error("useToast must be used within a ToastProvider");
  }
  return context;
};
