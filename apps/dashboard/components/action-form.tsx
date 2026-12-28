"use client";

import { useActionState } from "react";
import { useFormStatus } from "react-dom";
import { Button } from "@/components/ui/button";
import type { ActionState } from "@/app/actions";

function Submit({ label }: { label: string }) {
  const { pending } = useFormStatus();
  return (
    <Button type="submit" disabled={pending}>
      {pending ? "Working…" : label}
    </Button>
  );
}

/** Wraps a server action with inline success/error feedback (and one-time secret display). */
export function ActionForm({
  action,
  submitLabel,
  children,
  className,
}: {
  action: (prev: ActionState, form: FormData) => Promise<ActionState>;
  submitLabel: string;
  children?: React.ReactNode;
  className?: string;
}) {
  const [state, formAction] = useActionState(action, { ok: true, message: "" });
  return (
    <form action={formAction} className={className ?? "flex flex-wrap items-end gap-3"}>
      {children}
      <Submit label={submitLabel} />
      {state.message && (
        <p className={`w-full text-sm ${state.ok ? "text-emerald-700" : "text-destructive"}`} role="status">
          {state.message}
        </p>
      )}
      {state.secret && (
        <div className="w-full rounded-md border border-amber-400 bg-amber-50 p-3 text-sm">
          <p className="font-medium">{state.secretLabel ?? "Signing secret"} — shown once. Copy it now:</p>
          <code className="mt-1 block break-all font-mono">{state.secret}</code>
        </div>
      )}
    </form>
  );
}
