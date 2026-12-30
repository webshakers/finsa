import { useEffect, useRef, useState } from "react";
import { ensureFormattedWhatsAppText, type SermonJob, type SermonJobDetail, type SermonSummary, type ServiceLimits } from "@firman/contracts";
import bcaLogoUrl from "./assets/bca-logo.webp";

type RecorderState = "idle" | "recording" | "recorded";

const statusLabel: Record<SermonJob["status"], string> = {
  uploaded: "Menunggu diproses",
  preparing_audio: "Membersihkan audio",
  transcribing: "Membuat transkrip",
  classifying: "Memilah isi khotbah",
  summarizing: "Menyusun rangkuman",
  ready_for_review: "Siap ditinjau",
  failed: "Gagal",
};

const stageCeiling: Record<SermonJob["status"], number> = {
  uploaded: 14,
  preparing_audio: 34,
  transcribing: 54,
  classifying: 74,
  summarizing: 96,
  ready_for_review: 100,
  failed: 100,
};

function isJobProcessing(status: SermonJob["status"]): boolean {
  return status !== "ready_for_review" && status !== "failed";
}

function formatDuration(seconds: number) {
  return `${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;
}

function prepareDraft(summary: SermonSummary | null): SermonSummary | null {
  if (!summary) return null;
  return { ...summary, whatsappText: ensureFormattedWhatsAppText(summary) };
}

const DONATION_ACCOUNT_NUMBER = "2870435960";
const DONATION_ACCOUNT_NAME = "Daniel Dwipaskawijaya Kamasi";

function DonationCard({ onCopy }: { onCopy: () => void }) {
  return (
    <div className="donation-card">
      <div className="bank-header">
        <img className="bank-logo" src={bcaLogoUrl} alt="Logo Bank BCA" />
        <span className="bank-label">Transfer Bank BCA</span>
      </div>
      <strong className="account-number">{DONATION_ACCOUNT_NUMBER}</strong>
      <p className="account-name">a.n. {DONATION_ACCOUNT_NAME}</p>
      <button className="button-outline" type="button" onClick={onCopy}>
        SALIN NOMOR REKENING
      </button>
    </div>
  );
}

export function App() {
  const [authState, setAuthState] = useState<"checking" | "authenticated" | "required">("checking");
  const [loginError, setLoginError] = useState("");
  const [recorderState, setRecorderState] = useState<RecorderState>("idle");
  const [seconds, setSeconds] = useState(0);
  const [audioBlob, setAudioBlob] = useState<Blob | null>(null);
  const [file, setFile] = useState<File | null>(null);
  const [jobs, setJobs] = useState<SermonJob[]>([]);
  const [animatedProgress, setAnimatedProgress] = useState<Record<string, number>>({});
  const [openPanels, setOpenPanels] = useState<SermonJobDetail[]>([]);
  const [draftsById, setDraftsById] = useState<Record<string, SermonSummary>>({});
  const [panelMessages, setPanelMessages] = useState<Record<string, string>>({});
  const [limits, setLimits] = useState<ServiceLimits | null>(null);
  const [donationModalOpen, setDonationModalOpen] = useState(false);
  const [toastMessage, setToastMessage] = useState<string | null>(null);
  const [message, setMessage] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const wakeLockRef = useRef<WakeLockSentinel | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const jobsSectionRef = useRef<HTMLElement | null>(null);
  const previousStatusesRef = useRef<Map<string, SermonJob["status"]>>(new Map());
  const initializedJobsRef = useRef(false);
  const autoOpenedIdsRef = useRef<Set<string>>(new Set());
  const limitsLoadedRef = useRef(false);

  const previewSource = file ?? audioBlob;
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
    };
  }, []);

  function showToast(text: string) {
    setToastMessage(text);
    if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => {
      setToastMessage(null);
      toastTimerRef.current = null;
    }, 3_000);
  }

  useEffect(() => {
    if (!previewSource) { setPreviewUrl(null); return; }
    const url = URL.createObjectURL(previewSource);
    setPreviewUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [previewSource]);

  useEffect(() => {
    if (recorderState !== "recording") return;
    const warnBeforeLeaving = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warnBeforeLeaving);
    return () => window.removeEventListener("beforeunload", warnBeforeLeaving);
  }, [recorderState]);

  function pushPanel(detail: SermonJobDetail) {
    setOpenPanels((current) => [...current.filter((item) => item.job.id !== detail.job.id), detail]);
    if (detail.result) {
      const prepared = prepareDraft(detail.result.summary);
      if (prepared) {
        setDraftsById((current) => (current[detail.job.id] ? current : { ...current, [detail.job.id]: prepared }));
      }
    }
    setPanelMessages((current) => ({ ...current, [detail.job.id]: "" }));
  }

  function closePanel(jobId: string) {
    setOpenPanels((current) => current.filter((item) => item.job.id !== jobId));
  }

  useEffect(() => {
    if (!donationModalOpen && openPanels.length === 0) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (donationModalOpen) {
        setDonationModalOpen(false);
        return;
      }
      const top = openPanels[openPanels.length - 1];
      if (top) closePanel(top.job.id);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [donationModalOpen, openPanels]);

  useEffect(() => {
    let disposed = false;
    let timerId: number | undefined;
    const inFlightAutoFetch = new Set<string>();

    async function fetchAndStackCompleted(jobId: string) {
      if (inFlightAutoFetch.has(jobId)) return;
      inFlightAutoFetch.add(jobId);
      try {
        const response = await fetch(`/api/jobs/${jobId}`);
        if (!response.ok || disposed) return;
        const detail = await response.json() as SermonJobDetail;
        if (!disposed) {
          autoOpenedIdsRef.current.add(jobId);
          pushPanel(detail);
        }
      } catch {
        /* Abaikan error jaringan sementara; polling berikutnya akan mencoba lagi. */
      } finally {
        inFlightAutoFetch.delete(jobId);
      }
    }

    async function refresh(): Promise<SermonJob[] | null> {
      try {
        const response = await fetch("/api/jobs");
        if (response.status === 401) {
          if (!disposed) setAuthState("required");
          return null;
        }
        const data = await response.json();
        const nextJobs = (data.jobs ?? []) as SermonJob[];
        if (disposed) return null;

        if (!initializedJobsRef.current) {
          const initialMap = new Map<string, SermonJob["status"]>();
          for (const job of nextJobs) initialMap.set(job.id, job.status);
          previousStatusesRef.current = initialMap;
          initializedJobsRef.current = true;
        } else {
          const nextMap = new Map<string, SermonJob["status"]>();
          for (const job of nextJobs) {
            const prevStatus = previousStatusesRef.current.get(job.id);
            nextMap.set(job.id, job.status);
            const justCompleted = job.status === "ready_for_review" && prevStatus !== "ready_for_review";
            if (justCompleted && !autoOpenedIdsRef.current.has(job.id)) {
              void fetchAndStackCompleted(job.id);
            }
          }
          previousStatusesRef.current = nextMap;
        }

        setJobs(nextJobs);
        setAuthState("authenticated");
        if (!limitsLoadedRef.current) {
          limitsLoadedRef.current = true;
          void fetch("/api/limits").then((res) => (res.ok ? res.json() : null)).then((info: ServiceLimits | null) => {
            if (!disposed && info) setLimits(info);
            else if (!info) limitsLoadedRef.current = false;
          }).catch(() => {
            limitsLoadedRef.current = false;
          });
        }
        return nextJobs;
      } catch {
        /* Status sebelumnya tetap ditampilkan saat koneksi terputus. */
        return null;
      }
    }

    async function poll() {
      const nextJobs = await refresh();
      if (disposed) return;
      const anyActive = nextJobs?.some((job) => isJobProcessing(job.status)) ?? false;
      timerId = window.setTimeout(() => void poll(), anyActive ? 1_000 : 3_000);
    }

    void poll();
    return () => {
      disposed = true;
      if (timerId !== undefined) window.clearTimeout(timerId);
    };
  }, []);

  useEffect(() => {
    const needsAnimation = jobs.some((job) => {
      if (job.status === "failed") return false;
      const current = animatedProgress[job.id];
      if (job.status === "ready_for_review") {
        return current !== undefined && current < 100;
      }
      return isJobProcessing(job.status);
    });
    if (!needsAnimation) return;

    const timer = window.setInterval(() => {
      setAnimatedProgress((prev) => {
        let changed = false;
        const next = { ...prev };

        for (const job of jobs) {
          if (job.status === "failed") continue;

          const existing = prev[job.id];
          if (job.status === "ready_for_review") {
            if (existing !== undefined && existing < 100) {
              const step = Math.max(4, (100 - existing) * 0.45);
              next[job.id] = existing + step >= 99.5 ? 100 : existing + step;
              changed = true;
            }
            continue;
          }

          const baseline = existing ?? (job.status === "uploaded" ? 0 : Math.max(0, job.progress - 6));
          const ceiling = Math.min(97, Math.max(job.progress, stageCeiling[job.status]));
          let updated = baseline;

          if (baseline < job.progress) {
            updated = Math.min(job.progress, baseline + Math.max(1.2, (job.progress - baseline) * 0.3));
          } else if (baseline < ceiling) {
            updated = Math.min(ceiling, baseline + Math.max(0.28, (ceiling - baseline) * 0.06));
          }

          if (existing === undefined || Math.abs(updated - existing) > 0.01) {
            next[job.id] = updated;
            changed = true;
          }
        }

        return changed ? next : prev;
      });
    }, 100);

    return () => window.clearInterval(timer);
  }, [jobs, animatedProgress]);

  function getDisplayProgress(job: SermonJob): number {
    if (job.status === "failed") return job.progress;
    const animated = animatedProgress[job.id];
    if (job.status === "ready_for_review") {
      return animated !== undefined ? Math.round(animated) : 100;
    }
    if (animated !== undefined) return Math.min(99, Math.round(animated));
    return job.status === "uploaded" ? 0 : job.progress;
  }

  async function login(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setLoginError("");
    const form = new FormData(event.currentTarget);
    const response = await fetch("/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: form.get("password") }),
    });
    const body = await response.json();
    if (!response.ok) return setLoginError(body.message ?? "Login gagal.");
    setAuthState("authenticated");
    const jobsResponse = await fetch("/api/jobs");
    if (jobsResponse.ok) {
      const initialJobs = ((await jobsResponse.json()).jobs ?? []) as SermonJob[];
      const map = new Map<string, SermonJob["status"]>();
      for (const job of initialJobs) map.set(job.id, job.status);
      previousStatusesRef.current = map;
      initializedJobsRef.current = true;
      setJobs(initialJobs);
    }
  }

  async function openJob(job: SermonJob) {
    try {
      const response = await fetch(`/api/jobs/${job.id}`);
      const detail = await response.json() as SermonJobDetail & { message?: string };
      if (!response.ok) throw new Error(detail.message);
      if (detail.result) autoOpenedIdsRef.current.add(detail.job.id);
      pushPanel(detail);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Detail tidak dapat dibuka.");
    }
  }

  const pendingPanelIds = openPanels
    .filter((panel) => !panel.result && !panel.job.error)
    .map((panel) => panel.job.id)
    .join(",");

  useEffect(() => {
    if (!pendingPanelIds) return;
    const ids = pendingPanelIds.split(",").filter(Boolean);
    const timer = window.setInterval(async () => {
      for (const id of ids) {
        const response = await fetch(`/api/jobs/${id}`).catch(() => null);
        if (!response?.ok) continue;
        const detail = await response.json() as SermonJobDetail;
        setOpenPanels((current) => current.map((item) => (item.job.id === id ? detail : item)));
        if (detail.result) {
          autoOpenedIdsRef.current.add(id);
          const prepared = prepareDraft(detail.result.summary);
          if (prepared) {
            setDraftsById((current) => (current[id] ? current : { ...current, [id]: prepared }));
          }
        }
      }
    }, 1_200);
    return () => window.clearInterval(timer);
  }, [pendingPanelIds]);

  async function copyToClipboard(text: string, feedback: string) {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const textarea = document.createElement("textarea");
      textarea.value = text;
      textarea.style.position = "fixed";
      textarea.style.opacity = "0";
      document.body.appendChild(textarea);
      textarea.select();
      document.execCommand("copy");
      document.body.removeChild(textarea);
    }
    showToast(feedback);
  }

  async function retryJob(jobId: string) {
    const response = await fetch(`/api/jobs/${jobId}/retry`, { method: "POST" });
    const body = await response.json();
    if (!response.ok) {
      setPanelMessages((current) => ({ ...current, [jobId]: body.message }));
      return;
    }
    autoOpenedIdsRef.current.delete(jobId);
    previousStatusesRef.current.set(jobId, body.job.status);
    setAnimatedProgress((current) => ({ ...current, [jobId]: 0 }));
    setJobs((current) => current.map((item) => (item.id === jobId ? body.job : item)));
    setOpenPanels((current) => current.map((item) => (item.job.id === jobId ? { job: body.job, result: null } : item)));
    setDraftsById((current) => {
      const next = { ...current };
      delete next[jobId];
      return next;
    });
    setPanelMessages((current) => ({ ...current, [jobId]: "Pemrosesan dimulai ulang." }));
  }

  async function deleteJobById(jobId: string) {
    if (!window.confirm("Hapus job, rangkuman, dan audio yang masih tersimpan? Tindakan ini tidak dapat dibatalkan.")) return;
    const response = await fetch(`/api/jobs/${jobId}`, { method: "DELETE" });
    if (!response.ok) {
      setPanelMessages((current) => ({ ...current, [jobId]: "Rekaman gagal dihapus." }));
      return;
    }
    autoOpenedIdsRef.current.delete(jobId);
    previousStatusesRef.current.delete(jobId);
    setJobs((current) => current.filter((job) => job.id !== jobId));
    closePanel(jobId);
    setDraftsById((current) => {
      const next = { ...current };
      delete next[jobId];
      return next;
    });
  }

  useEffect(() => {
    if (recorderState !== "recording") return;
    const timer = window.setInterval(() => setSeconds((value) => value + 1), 1000);
    return () => window.clearInterval(timer);
  }, [recorderState]);

  async function startRecording() {
    setMessage("");
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
      const preferredMimeType = "audio/webm;codecs=opus";
      const recorder = MediaRecorder.isTypeSupported(preferredMimeType)
        ? new MediaRecorder(stream, { mimeType: preferredMimeType })
        : new MediaRecorder(stream);
      chunksRef.current = [];
      recorder.ondataavailable = (event) => event.data.size && chunksRef.current.push(event.data);
      recorder.onstop = () => {
        setAudioBlob(new Blob(chunksRef.current, { type: recorder.mimeType }));
        setRecorderState("recorded");
      };
      streamRef.current = stream;
      recorderRef.current = recorder;
      wakeLockRef.current = await navigator.wakeLock?.request("screen").catch(() => null) ?? null;
      setSeconds(0);
      setFile(null);
      recorder.start(1000);
      setRecorderState("recording");
    } catch {
      setMessage("Mikrofon tidak dapat diakses. Periksa izin browser atau unggah rekaman.");
    }
  }

  function stopRecording() {
    recorderRef.current?.stop();
    streamRef.current?.getTracks().forEach((track) => track.stop());
    void wakeLockRef.current?.release();
    wakeLockRef.current = null;
  }

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const selectedAudio = file ?? (audioBlob ? new File([audioBlob], `khotbah-${Date.now()}.webm`, { type: audioBlob.type }) : null);
    if (!selectedAudio) return setMessage("Rekam atau pilih berkas audio terlebih dahulu.");
    if (limits && selectedAudio.size > limits.maxUploadMb * 1024 * 1024) {
      return setMessage(`Ukuran audio melebihi batas ${limits.maxUploadMb} MB.`);
    }

    const data = new FormData(form);
    data.set("audio", selectedAudio);
    setSubmitting(true);
    setMessage("");
    try {
      const response = await fetch("/api/jobs", { method: "POST", body: data });
      const body = await response.json();
      if (!response.ok) throw new Error(body.message);
      const createdJob = body.job as SermonJob;
      previousStatusesRef.current.set(createdJob.id, createdJob.status);
      setAnimatedProgress((current) => ({ ...current, [createdJob.id]: 0 }));
      setJobs((current) => [createdJob, ...current]);
      setAudioBlob(null);
      setFile(null);
      setRecorderState("idle");
      setSeconds(0);
      form.reset();
      showToast("✓ Rekaman berhasil masuk antrean pemrosesan.");
      jobsSectionRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Upload gagal.");
    } finally {
      setSubmitting(false);
    }
  }

  if (authState === "checking") return <main className="auth-page"><div className="auth-card"><span className="brand">FINSA</span><p>Menyiapkan ruang kerja…</p></div></main>;

  if (authState === "required") return <main className="auth-page"><form className="auth-card" onSubmit={login}>
    <span className="brand">FINSA</span><p className="eyebrow">Ruang kerja privat</p><h1>Selamat datang kembali.</h1>
    <label>Kata sandi<input name="password" type="password" autoComplete="current-password" required autoFocus /></label>
    <button className="submit">MASUK →</button>{loginError && <p className="message">{loginError}</p>}
  </form></main>;

  const topPanel = openPanels[openPanels.length - 1];

  return (
    <main>
      <header className="masthead">
        <a className="brand" href="#top" aria-label="FINSA">FINSA</a>
        <p>AI sermon intelligence</p>
        <span className="edition">BETA · ID</span>
      </header>

      <section className="hero" id="top">
        <p className="eyebrow">FINSA · Dari suara menjadi pesan yang dapat dibawa pulang</p>
        <h1>Firman tidak berhenti<br />saat ibadah selesai.</h1>
        <p className="intro">Rekam khotbah, pisahkan suara yang relevan, dan susun ringkasan yang tetap setia pada pesan aslinya.</p>
      </section>

      <section className="workspace">
        <div className="section-heading"><span>01</span><h2>Rekam ibadah</h2><p>Audio tetap milik komunitas Anda.</p></div>
        <form className="recorder-grid" onSubmit={submit}>
          <div className={`recorder ${recorderState}`}>
            <div className="signal" aria-hidden="true">{Array.from({ length: 31 }, (_, i) => <i key={i} style={{ height: `${12 + ((i * 17) % 46)}px` }} />)}</div>
            <strong>{recorderState === "recording" ? "SEDANG MEREKAM" : recorderState === "recorded" ? "REKAMAN SIAP" : "MIKROFON SIAP"}</strong>
            <time>{formatDuration(seconds)}</time>
            {recorderState === "recording" ? (
              <button className="record-button stop" type="button" onClick={stopRecording}><span /> Hentikan</button>
            ) : (
              <button className="record-button" type="button" onClick={startRecording}><span /> Mulai rekam</button>
            )}
            <label className="upload-link">atau unggah rekaman
              <input type="file" accept="audio/*" onChange={(e) => { setFile(e.target.files?.[0] ?? null); setAudioBlob(null); setRecorderState("idle"); }} />
            </label>
            {file && <small>{file.name}</small>}
            {previewUrl && <audio className="audio-preview" controls src={previewUrl}>Browser Anda tidak mendukung pemutar audio.</audio>}
          </div>

          <div className="metadata">
            <label>Judul ibadah<input name="title" placeholder="Ibadah Minggu Pagi" required /></label>
            <label>Tanggal<input name="serviceDate" type="date" defaultValue={new Date().toISOString().slice(0, 10)} required /></label>
            <label>Nama pengkhotbah <em>opsional</em><input name="speakerHint" placeholder="Pdt. ..." /></label>
            <label className="consent"><input name="consent" type="checkbox" required /> Saya memiliki izin untuk merekam dan memproses audio ini.</label>
            <button className="submit" disabled={submitting || recorderState === "recording"}>{submitting ? "MENGUNGGAH…" : "PROSES REKAMAN →"}</button>
            <p className="rules-note">
              {limits
                ? `Maks. ${limits.maxUploadMb} MB · Maks. ${limits.maxActiveJobsPerUser} proses aktif per pengguna (${limits.maxUploadsPerHour}/jam) · Audio dihapus otomatis setelah selesai · Ringkasan tersimpan ${limits.jobTtlHours} jam.`
                : "Audio asli dihapus otomatis setelah selesai diringkas. Tidak perlu login."}
            </p>
            {message && <p className="message" role="status">{message}</p>}
          </div>
        </form>
      </section>

      <section className="jobs" id="ruang-kerja" ref={jobsSectionRef}>
        <div className="section-heading"><span>02</span><h2>Ruang kerja</h2><p>{jobs.length} rekaman</p></div>
        {jobs.length === 0 ? <div className="empty"><b>Belum ada rekaman.</b><p>Rekaman pertama Anda akan tampil di sini dan bergerak melalui proses transkripsi, pemilahan, serta rangkuman.</p></div> : (
          <div className="job-list">{jobs.map((job) => {
            const processing = isJobProcessing(job.status);
            const displayProgress = getDisplayProgress(job);
            return (
              <article className="job" key={job.id} onClick={() => void openJob(job)} tabIndex={0} onKeyDown={(event) => event.key === "Enter" && void openJob(job)}>
                <div><small>{new Date(job.serviceDate).toLocaleDateString("id-ID", { day: "numeric", month: "long", year: "numeric" })}</small><h3>{job.title}</h3><p>{job.speakerHint || "Pembicara akan dideteksi"}</p></div>
                <div className="status">
                  <span>{displayProgress}%</span>
                  <div className="progress-track" role="progressbar" aria-valuenow={displayProgress} aria-valuemin={0} aria-valuemax={100}>
                    <div className={`progress-fill ${processing ? "active" : ""}`} style={{ width: `${displayProgress}%` }} />
                  </div>
                  <b className="status-text">
                    {processing && <span className="spinner" aria-hidden="true" />}
                    {statusLabel[job.status]}
                  </b>
                </div>
              </article>
            );
          })}</div>
        )}
      </section>

      {openPanels.length > 0 && <div className="detail-backdrop" role="presentation" onMouseDown={() => { if (topPanel) closePanel(topPanel.job.id); }}>
        {openPanels.map((panel, index) => {
          const job = jobs.find((item) => item.id === panel.job.id) ?? panel.job;
          const processing = isJobProcessing(job.status);
          const displayProgress = getDisplayProgress(job);
          const draft = draftsById[job.id] ?? (panel.result ? prepareDraft(panel.result.summary) : null);
          const stackDepth = openPanels.length - 1 - index;
          const detailMessage = panelMessages[job.id];

          return (
            <section
              key={job.id}
              className={`detail ${stackDepth > 0 ? "stacked-behind" : ""}`}
              style={{
                zIndex: 21 + index,
                ["--stack-depth" as string]: stackDepth,
              }}
              role="dialog"
              aria-modal={stackDepth === 0}
              aria-labelledby={`detail-title-${job.id}`}
              onMouseDown={(event) => event.stopPropagation()}
            >
              <button className="detail-close" onClick={() => closePanel(job.id)} aria-label="Tutup">×</button>
              <p className="eyebrow">
                Hasil analisis{openPanels.length > 1 ? ` · Tumpukan ${index + 1}/${openPanels.length}` : ""} · {statusLabel[job.status]}
              </p>
              {job.analysisProvider === "mock" && <div className="mock-warning"><b>MODE SIMULASI</b><span>Ini bukan transkripsi audio. Aktifkan Gemini dan unggah ulang rekaman.</span></div>}
              <h2 id={`detail-title-${job.id}`}>{panel.result?.summary.title || job.title}</h2>
              {job.error && <div className="error-box"><b>Pemrosesan belum berhasil</b><p>{job.error}</p><button className="button-outline" onClick={() => void retryJob(job.id)}>COBA LAGI</button></div>}
              {!panel.result && !job.error && <div className="processing-box">
                <div className="progress-track light" role="progressbar" aria-valuenow={displayProgress} aria-valuemin={0} aria-valuemax={100}>
                  <div className={`progress-fill ${processing ? "active" : ""}`} style={{ width: `${displayProgress}%` }} />
                </div>
                <p className="processing-caption">
                  {processing && <span className="spinner dark" aria-hidden="true" />}
                  <span>{displayProgress}% · {statusLabel[job.status]}. Anda boleh menutup panel ini.</span>
                </p>
              </div>}
              {panel.result && draft && <>
                <h3 className="first-heading">Siap dibagikan</h3>
                <textarea
                  className="whatsapp-copy"
                  value={draft.whatsappText}
                  onChange={(event) => {
                    setDraftsById((current) => ({
                      ...current,
                      [job.id]: { ...draft, whatsappText: event.target.value },
                    }));
                  }}
                />
                <div className="share-actions">
                  <button className="button-outline" type="button" onClick={() => void copyToClipboard(draft.whatsappText, "✓ Teks sudah disalin ke clipboard")}>SALIN TEKS</button>
                  <a
                    className="whatsapp-button"
                    href={`https://wa.me/?text=${encodeURIComponent(draft.whatsappText)}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    onClick={() => setDonationModalOpen(true)}
                  >
                    BAGIKAN KE WHATSAPP →
                  </a>
                </div>
                <p className="share-hint">Membuka WhatsApp melalui tautan khusus (wa.me) dengan teks ringkasan terisi otomatis untuk dikirim ke chat pribadi atau grup.</p>
                <button className="reprocess-link" onClick={() => void retryJob(job.id)}>Hasil tidak lengkap? Proses ulang audio</button>
                {detailMessage && <p className="message" role="status">{detailMessage}</p>}
                <div className="theme"><span>Tema utama</span><p>{panel.result.summary.mainTheme}</p></div>
                <h3>Poin-poin penting</h3>
                <ol className="key-points">{panel.result.summary.keyPoints.map((item, pointIndex) => <li key={pointIndex}>
                  <b>{item.point}</b>
                  <p>{item.explanation}</p>
                  <small>{item.sourceTimestamps.join(" · ")}</small>
                </li>)}</ol>
                {!!panel.result.summary.scriptureReferences.length && <><h3>Referensi Alkitab</h3><div className="scriptures">{panel.result.summary.scriptureReferences.map((item) => <span key={item.reference}>{item.reference}{!item.explicitlyMentioned && " (?)"}</span>)}</div></>}
                <details><summary>Lihat transkrip dan klasifikasi</summary><div className="segments">{panel.result.segments.map((segment, segmentIndex) => <div className={segment.relevantToSermon ? "relevant" : "excluded"} key={`${segment.startSeconds}-${segmentIndex}`}>
                  <time>{formatDuration(Math.round(segment.startSeconds))}</time><b>{segment.speaker}</b><em>{segment.type}</em><p>{segment.text}</p>
                </div>)}</div></details>
              </>}
              <button className="danger-link" onClick={() => void deleteJobById(job.id)}>Hapus rekaman dan seluruh hasilnya</button>
            </section>
          );
        })}
      </div>}

      <section className="support" id="donasi">
        <div className="section-heading"><span>03</span><h2>Dukung proyek ini</h2><p>Donasi sukarela</p></div>
        <div className="support-grid">
          <div className="support-copy">
            <b>FINSA tersedia gratis tanpa login.</b>
            <p>Jika alat ini membantu pelayanan dan jemaat Anda, Anda dapat mengirimkan dukungan sukarela untuk membantu biaya server serta kuota AI.</p>
          </div>
          <DonationCard onCopy={() => void copyToClipboard(DONATION_ACCOUNT_NUMBER, "✓ Nomor rekening BCA sudah disalin.")} />
        </div>
      </section>

      {donationModalOpen && <div className="donation-modal-backdrop" role="presentation" onMouseDown={() => setDonationModalOpen(false)}>
        <section className="donation-modal" role="dialog" aria-modal="true" aria-labelledby="donation-modal-title" onMouseDown={(event) => event.stopPropagation()}>
          <button className="detail-close" onClick={() => setDonationModalOpen(false)} aria-label="Tutup">×</button>
          <p className="eyebrow">Terima kasih sudah berbagi</p>
          <h2 id="donation-modal-title">Dukung proyek ini</h2>
          <p className="donation-modal-intro">
            FINSA gratis tanpa login. Jika rangkuman ini memberkati dan membantu pelayanan Anda, dukungan sukarela Anda membantu biaya server serta kuota AI.
          </p>
          <DonationCard onCopy={() => void copyToClipboard(DONATION_ACCOUNT_NUMBER, "✓ Nomor rekening BCA sudah disalin.")} />
          <button className="danger-link donation-later" type="button" onClick={() => setDonationModalOpen(false)}>Tutup</button>
        </section>
      </div>}

      {toastMessage && <div className="toast" role="status" aria-live="polite">{toastMessage}</div>}

      <footer>
        <b>FINSA</b>
        <p className="credits">
          Dibuat oleh{" "}
          <a href="https://www.instagram.com/webshake.id" target="_blank" rel="noopener noreferrer">Webshake ID</a>
          {" · "}
          Pembuat:{" "}
          <a href="https://www.instagram.com/nielnimation" target="_blank" rel="noopener noreferrer">Daniel Kamasi</a>
        </p>
        <span>Privasi · Akurasi</span>
      </footer>
    </main>
  );
}
