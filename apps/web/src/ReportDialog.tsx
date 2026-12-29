import { useEffect, useRef, useState, type FormEvent } from "react";
import { REPORT_REASONS, type ReportReason } from "@omj/shared";
import { api, LIVE } from "./api.ts";
import { sendReport } from "./votes.ts";

const LABELS: Record<ReportReason, string> = {
  offensive: "It's offensive",
  not_family_friendly: "It isn't family-friendly",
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

  // Closed before it is removed, so that the browser puts the focus back on the button that opened it.
  const finish = (sent: boolean) => {
    dialog.current?.close();
    onClose(sent);
  };

  async function send(event: FormEvent) {
    event.preventDefault();
    if (!reason) return setError("Choose a reason first.");
    setSending(true);
    setError("");
    try {
      await (LIVE ? api.report(jokeId, reason) : sendReport(jokeId, reason));
      finish(true);
    } catch (cause) {
      setError(`Your report wasn't sent. ${(cause as Error).message}`);
      setSending(false);
    }
  }

  return (
    <dialog
      ref={dialog}
      aria-labelledby="report-title"
      onCancel={(event) => {
        event.preventDefault();
        finish(false);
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
          <button type="button" className="vote" onClick={() => finish(false)}>Cancel</button>
          <button type="submit" className="next" disabled={sending}>Report joke</button>
        </div>
      </form>
    </dialog>
  );
}
