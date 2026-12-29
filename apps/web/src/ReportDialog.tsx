import { useEffect, useRef, useState, type FormEvent } from "react";
import { REPORT_REASONS, type ReportReason } from "@omj/shared";
import { api } from "./api.ts";

const LABELS: Record<ReportReason, string> = {
  offensive: "It's offensive",
  not_family_friendly: "It isn't family-friendly",
  duplicate: "It's the same as another joke",
  nonsense: "It doesn't make sense",
  other: "Something else",
};

export function ReportDialog({ jokeId, onClose }: { jokeId: number; onClose: (sent: boolean) => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [reason, setReason] = useState<ReportReason | null>(null);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);

  async function send(event: FormEvent) {
    event.preventDefault();
    if (!reason) return setError("Choose a reason first.");
    setSending(true);
    setError("");
    try {
      await api.report(jokeId, reason);
      onClose(true);
    } catch (cause) {
      setError((cause as Error).message);
      setSending(false);
    }
  }

  return (
    <dialog
      ref={dialog}
      aria-labelledby="report-title"
      onCancel={(event) => {
        event.preventDefault();
        onClose(false);
      }}
    >
      <form onSubmit={send}>
        <h2 id="report-title">What's wrong with this joke?</h2>
        {REPORT_REASONS.map((r) => (
          <label key={r}>
            <input type="radio" name="reason" value={r} checked={reason === r} onChange={() => setReason(r)} />
            {LABELS[r]}
          </label>
        ))}
        <p className="notice" role="alert">{error}</p>
        <div className="controls">
          <button type="button" className="vote" onClick={() => onClose(false)}>Cancel</button>
          <button type="submit" className="next" disabled={sending}>Report joke</button>
        </div>
      </form>
    </dialog>
  );
}
