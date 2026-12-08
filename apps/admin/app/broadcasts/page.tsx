"use client";
import Link from "next/link";
import { useCallback, useEffect, useState, useRef } from "react";
import type {
  Broadcast,
  BroadcastPayload,
  Stats,
} from "@house-of-stars/database/broadcast";

type Delivery = {
  recipient_id: number;
  status: string;
  attempts: number;
  result_code: string | null;
};
const empty: BroadcastPayload = {
  kind: "text",
  text: "",
  entities: [],
  buttons: [],
};
export default function BroadcastsPage() {
  const [list, setList] = useState<Broadcast[]>([]),
    [selected, setSelected] = useState<Broadcast | null>(null);
  const [stats, setStats] = useState<Stats>({}),
    [report, setReport] = useState<Stats>({}),
    [deliveries, setDeliveries] = useState<Delivery[]>([]);
  const [payload, setPayload] = useState<BroadcastPayload>(empty);
  const messageInput = useRef<HTMLTextAreaElement>(null);
  const [error, setError] = useState(""),
    [busy, setBusy] = useState(false),
    [dirty, setDirty] = useState(false),
    [confirmed, setConfirmed] = useState(false),
    [page, setPage] = useState(0);
  const selectedId = selected?.id;
  const load = useCallback(async () => {
    const r = await fetch(
      `/api/admin/broadcasts${selectedId ? `?id=${selectedId}&page=${page}` : ""}`,
      { cache: "no-store" },
    );
    const data = await r.json();
    if (!r.ok) throw new Error(data.error);
    setStats(data.stats);
    setList(data.broadcasts);
    if (data.broadcast) {
      setSelected((current) => {
        if (!current || current.id !== data.broadcast.id) return current;
        // Preserve the revision the editor actually loaded. An edit in the bot
        // must make a stale dashboard save/confirmation fail, not overwrite it.
        if (
          current.status === "draft" &&
          data.broadcast.status === "draft" &&
          current.revision !== data.broadcast.revision
        )
          return current;
        return data.broadcast;
      });
      setReport(data.report);
      setDeliveries(data.deliveries);
    }
  }, [selectedId, page]);
  useEffect(() => {
    const refresh = () => {
      void load().catch((e) => setError(e.message));
    };
    refresh();
    const timer = setInterval(refresh, 5000);
    return () => clearInterval(timer);
  }, [load]);
  function choose(b: Broadcast) {
    setSelected(b);
    setPayload(b.payload ?? empty);
    setDirty(false);
    setConfirmed(false);
    setPage(0);
  }
  function format(type: string) {
    const input = messageInput.current;
    if (!input || input.selectionStart === input.selectionEnd) {
      setError("Select some message text first.");
      return;
    }
    const offset = input.selectionStart,
      length = input.selectionEnd - offset;
    setPayload((p) => ({
      ...p,
      entities: [...p.entities, { type, offset, length }],
    }));
    setDirty(true);
    setError("");
  }
  async function action(action: string) {
    setBusy(true);
    setError("");
    try {
      const r = await fetch("/api/admin/broadcasts", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          action,
          id: selected?.id,
          revision: selected?.revision,
          ...(action === "save" ? { payload } : {}),
        }),
      });
      const data = await r.json();
      if (!r.ok) throw new Error(data.error);
      choose(data.broadcast);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Request failed");
    } finally {
      setBusy(false);
    }
  }
  async function upload(file: File) {
    setBusy(true);
    setError("");
    try {
      const form = new FormData();
      form.set("file", file);
      form.set("kind", payload.kind);
      const r = await fetch("/api/admin/broadcasts", {
        method: "POST",
        body: form,
      });
      const data = await r.json();
      if (!r.ok) throw new Error(data.error);
      setPayload((p) => ({ ...p, fileId: data.fileId }));
      setDirty(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Upload failed");
    } finally {
      setBusy(false);
    }
  }
  const editable = selected?.status === "draft";
  return (
    <main className="min-h-screen bg-slate-50 p-6 text-slate-900">
      <div className="mx-auto max-w-6xl space-y-6">
        <header className="flex items-center justify-between">
          <div>
            <Link href="/" className="text-indigo-700">
              ← Orders
            </Link>
            <h1 className="text-3xl font-bold">Broadcasts</h1>
          </div>
          <button
            disabled={busy}
            onClick={() => void action("create")}
            className="rounded bg-indigo-700 px-4 py-2 text-white"
          >
            New announcement
          </button>
        </header>
        {error && (
          <p role="alert" className="rounded bg-red-50 p-4 text-red-800">
            {error}
          </p>
        )}
        <section
          aria-label="Recipient statistics"
          className="grid grid-cols-2 gap-3 md:grid-cols-5"
        >
          {Object.entries(stats).map(([key, value]) => (
            <article key={key} className="rounded border bg-white p-3">
              <p className="text-sm capitalize">{key.replaceAll("_", " ")}</p>
              <strong className="text-2xl">{value}</strong>
            </article>
          ))}
        </section>
        <p className="text-sm text-slate-600">
          Existing and historical source counts overlap. Only eligible
          recipients receive announcements. Historical counts reflect recovered
          or imported records, not complete historical coverage.
        </p>
        <div className="grid gap-6 md:grid-cols-[260px_1fr]">
          <aside className="space-y-2">
            <h2 className="font-bold">Broadcast history</h2>
            {list.map((b) => (
              <button
                key={b.id}
                onClick={() => choose(b)}
                className={`block w-full rounded border p-3 text-left ${selected?.id === b.id ? "bg-indigo-50" : "bg-white"}`}
              >
                <span className="block truncate">
                  {b.payload?.text || "Untitled draft"}
                </span>
                <small>
                  {b.status} · {new Date(b.created_at).toLocaleString()}
                </small>
              </button>
            ))}
          </aside>
          <section className="space-y-4 rounded border bg-white p-5">
            {!selected ? (
              <p>Create or select an announcement.</p>
            ) : (
              <>
                <h2 className="text-xl font-bold">
                  {editable ? "Compose announcement" : "Delivery progress"}
                </h2>
                <p className="break-all text-sm">
                  {selected.id} · {selected.status}
                </p>
                {editable && (
                  <fieldset disabled={busy} className="space-y-4">
                    <label className="block">
                      Content type
                      <select
                        value={payload.kind}
                        onChange={(e) => {
                          setPayload((p) => ({
                            ...p,
                            kind: e.target.value as BroadcastPayload["kind"],
                            fileId: undefined,
                          }));
                          setDirty(true);
                        }}
                        className="ml-3 rounded border p-2"
                      >
                        {[
                          "text",
                          "photo",
                          "video",
                          "animation",
                          "document",
                        ].map((k) => (
                          <option key={k}>{k}</option>
                        ))}
                      </select>
                    </label>
                    {payload.kind !== "text" && (
                      <>
                        <label className="block">
                          Attachment{" "}
                          <input
                            type="file"
                            onChange={(e) => {
                              const file = e.target.files?.[0];
                              if (file) void upload(file);
                            }}
                          />
                        </label>
                        <p className="text-sm">
                          Selecting a file sends it only to your authorized
                          Telegram account to prepare the attachment. For larger
                          files, compose in the bot.
                        </p>
                        <label className="block">
                          Telegram file ID
                          <input
                            className="block w-full rounded border p-2"
                            value={payload.fileId ?? ""}
                            onChange={(e) => {
                              setPayload((p) => ({
                                ...p,
                                fileId: e.target.value,
                              }));
                              setDirty(true);
                            }}
                          />
                        </label>
                      </>
                    )}
                    <label className="block">
                      {payload.kind === "text" ? "Message" : "Caption"}
                      <textarea
                        ref={messageInput}
                        className="mt-1 block min-h-40 w-full rounded border p-3"
                        maxLength={payload.kind === "text" ? 4096 : 1024}
                        value={payload.text}
                        onChange={(e) => {
                          setPayload((p) => ({
                            ...p,
                            text: e.target.value,
                            entities: [],
                          }));
                          setDirty(true);
                        }}
                      />
                    </label>
                    <div className="flex flex-wrap gap-2">
                      {[
                        "bold",
                        "italic",
                        "underline",
                        "strikethrough",
                        "spoiler",
                        "code",
                      ].map((type) => (
                        <button
                          key={type}
                          className="rounded border px-2 py-1 capitalize"
                          onClick={() => format(type)}
                        >
                          {type}
                        </button>
                      ))}
                      <button
                        className="rounded border px-2 py-1"
                        onClick={() => {
                          setPayload((p) => ({ ...p, entities: [] }));
                          setDirty(true);
                        }}
                      >
                        Clear formatting
                      </button>
                    </div>
                    <p className="text-sm text-slate-600">
                      Select text to apply formatting. Editing message text
                      clears formatting so it can be reapplied to the new
                      wording.
                    </p>
                    <h3 className="font-semibold">Inline buttons</h3>
                    {payload.buttons.map((row, ri) => (
                      <div key={ri} className="space-y-2 rounded border p-3">
                        <p className="text-sm">Row {ri + 1}</p>
                        {row.map((b, bi) => (
                          <div key={bi} className="flex flex-wrap gap-2">
                            <input
                              aria-label={`Button ${ri + 1}.${bi + 1} label`}
                              placeholder="Button label"
                              className="min-w-0 flex-1 rounded border p-2"
                              value={b.text}
                              onChange={(e) => {
                                setPayload((p) => ({
                                  ...p,
                                  buttons: p.buttons.map((r, i) =>
                                    i === ri
                                      ? r.map((v, j) =>
                                          j === bi
                                            ? { ...v, text: e.target.value }
                                            : v,
                                        )
                                      : r,
                                  ),
                                }));
                                setDirty(true);
                              }}
                            />
                            <input
                              aria-label={`Button ${ri + 1}.${bi + 1} URL`}
                              placeholder="https://example.com"
                              className="min-w-0 flex-1 rounded border p-2"
                              value={b.url}
                              onChange={(e) => {
                                setPayload((p) => ({
                                  ...p,
                                  buttons: p.buttons.map((r, i) =>
                                    i === ri
                                      ? r.map((v, j) =>
                                          j === bi
                                            ? { ...v, url: e.target.value }
                                            : v,
                                        )
                                      : r,
                                  ),
                                }));
                                setDirty(true);
                              }}
                            />
                            <button
                              onClick={() => {
                                setPayload((p) => ({
                                  ...p,
                                  buttons: p.buttons
                                    .map((r, i) =>
                                      i === ri
                                        ? r.filter((_, j) => j !== bi)
                                        : r,
                                    )
                                    .filter((r) => r.length),
                                }));
                                setDirty(true);
                              }}
                            >
                              Remove
                            </button>
                          </div>
                        ))}
                        <button
                          disabled={row.length >= 4}
                          onClick={() => {
                            setPayload((p) => ({
                              ...p,
                              buttons: p.buttons.map((r, i) =>
                                i === ri
                                  ? [...r, { text: "", url: "https://" }]
                                  : r,
                              ),
                            }));
                            setDirty(true);
                          }}
                        >
                          Add button to row
                        </button>
                      </div>
                    ))}
                    <div className="flex gap-2">
                      <button
                        disabled={payload.buttons.length >= 10}
                        className="rounded border px-3 py-2"
                        onClick={() => {
                          setPayload((p) => ({
                            ...p,
                            buttons: [
                              ...p.buttons,
                              [{ text: "", url: "https://" }],
                            ],
                          }));
                          setDirty(true);
                        }}
                      >
                        Add button row
                      </button>
                      <button
                        disabled={payload.buttons.length >= 10}
                        className="rounded border px-3 py-2"
                        onClick={() => {
                          setPayload((p) => ({
                            ...p,
                            buttons: [
                              ...p.buttons,
                              [
                                {
                                  text: "Open House of Stars",
                                  url: "https://houseofstars.tech",
                                },
                              ],
                            ],
                          }));
                          setDirty(true);
                        }}
                      >
                        Add Open House of Stars button
                      </button>
                    </div>
                    <div className="rounded bg-slate-50 p-4">
                      <h3 className="font-semibold">Message draft</h3>
                      <p className="whitespace-pre-wrap">{payload.text}</p>
                      {payload.fileId && (
                        <p>Attachment prepared: {payload.kind}</p>
                      )}
                      <p className="mt-3 text-sm">
                        Use Telegram preview below to see exact formatting,
                        media, and buttons before confirmation.
                      </p>
                    </div>
                    <div className="flex flex-wrap gap-2">
                      <button
                        className="rounded border px-3 py-2"
                        onClick={() => void action("save")}
                      >
                        Save draft
                      </button>
                      <button
                        disabled={dirty || !selected.payload}
                        className="rounded border px-3 py-2 disabled:opacity-40"
                        onClick={() => void action("preview")}
                      >
                        Preview in my Telegram
                      </button>
                      <button
                        disabled={dirty || !selected.payload}
                        className="rounded border px-3 py-2 disabled:opacity-40"
                        onClick={() => void action("test")}
                      >
                        Send test to me
                      </button>
                    </div>
                    <p>
                      Eligible now: <strong>{stats.eligible ?? 0}</strong>. At
                      20 messages/s, at least{" "}
                      {Math.ceil((stats.eligible ?? 0) / 20)} seconds; actual
                      delivery may take longer. Recipients are selected when you
                      confirm.
                    </p>
                    <label className="block">
                      <input
                        type="checkbox"
                        checked={confirmed}
                        onChange={(e) => setConfirmed(e.target.checked)}
                      />{" "}
                      I reviewed the exact Telegram preview and approve sending
                      this announcement to eligible recipients.
                    </label>
                    <button
                      disabled={
                        !confirmed ||
                        dirty ||
                        !selected.payload ||
                        selected.preview_revision !== selected.revision
                      }
                      className="rounded bg-indigo-700 px-4 py-2 text-white disabled:opacity-40"
                      onClick={() => void action("confirm")}
                    >
                      Confirm broadcast
                    </button>
                  </fieldset>
                )}
                {!editable && (
                  <>
                    <div className="flex flex-wrap gap-4">
                      {Object.entries(report).map(([k, v]) => (
                        <p key={k}>
                          <strong>{v}</strong> {k}
                        </p>
                      ))}
                    </div>
                    <p>
                      Elapsed:{" "}
                      {selected.started_at
                        ? Math.max(
                            0,
                            Math.floor(
                              ((selected.finished_at
                                ? Date.parse(selected.finished_at)
                                : Date.now()) -
                                Date.parse(selected.started_at)) /
                                1000,
                            ),
                          )
                        : 0}
                      s
                    </p>
                    <p>Final summary: {selected.summary_status}</p>
                  </>
                )}
                <div className="flex gap-2">
                  {["queued", "running"].includes(selected.status) && (
                    <button
                      disabled={busy}
                      className="rounded border px-3 py-2"
                      onClick={() => void action("pause")}
                    >
                      Pause
                    </button>
                  )}
                  {selected.status === "paused" && (
                    <button
                      disabled={busy}
                      className="rounded border px-3 py-2"
                      onClick={() => void action("resume")}
                    >
                      Resume
                    </button>
                  )}
                  {!["completed", "cancelled"].includes(selected.status) && (
                    <button
                      disabled={busy}
                      className="rounded border border-red-300 px-3 py-2 text-red-700"
                      onClick={() => void action("cancel")}
                    >
                      Cancel remaining deliveries
                    </button>
                  )}
                </div>
                {!editable && (
                  <>
                    <table className="w-full text-left text-sm">
                      <caption className="text-left font-semibold">
                        Delivery report
                      </caption>
                      <thead>
                        <tr>
                          <th>Recipient</th>
                          <th>Result</th>
                          <th>Attempts</th>
                          <th>Code</th>
                        </tr>
                      </thead>
                      <tbody>
                        {deliveries.map((d) => (
                          <tr key={d.recipient_id}>
                            <td>{d.recipient_id}</td>
                            <td>{d.status}</td>
                            <td>{d.attempts}</td>
                            <td>{d.result_code}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                    <div className="flex gap-3">
                      <button
                        disabled={page === 0}
                        onClick={() => setPage((p) => p - 1)}
                      >
                        Previous page
                      </button>
                      <span>Page {page + 1}</span>
                      <button
                        disabled={deliveries.length < 100}
                        onClick={() => setPage((p) => p + 1)}
                      >
                        Next page
                      </button>
                    </div>
                  </>
                )}
              </>
            )}
          </section>
        </div>
      </div>
    </main>
  );
}
