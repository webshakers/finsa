import { useEffect, useRef, useState } from "react";
import type { SermonJob, SermonJobDetail, SermonSummary } from "@firman/contracts";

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

function formatDuration(seconds: number) {
  return `${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;
}

export function App() {
  const [authState, setAuthState] = useState<"checking" | "authenticated" | "required">("checking");
  const [loginError, setLoginError] = useState("");
  const [recorderState, setRecorderState] = useState<RecorderState>("idle");
  const [seconds, setSeconds] = useState(0);
  const [audioBlob, setAudioBlob] = useState<Blob | null>(null);
  const [file, setFile] = useState<File | null>(null);
  const [jobs, setJobs] = useState<SermonJob[]>([]);
  const [selected, setSelected] = useState<SermonJobDetail | null>(null);
  const [draft, setDraft] = useState<SermonSummary | null>(null);
  const [destination, setDestination] = useState("");
  const [detailMessage, setDetailMessage] = useState("");
  const [message, setMessage] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const wakeLockRef = useRef<WakeLockSentinel | null>(null);

  const previewSource = file ?? audioBlob;
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);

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

  useEffect(() => {
    let active = true;
    async function refresh() {
      try {
        const response = await fetch("/api/jobs");
        if (response.status === 401) {
          if (active) setAuthState("required");
          return;
        }
        const data = await response.json();
        if (active) { setJobs(data.jobs ?? []); setAuthState("authenticated"); }
      } catch { /* Status sebelumnya tetap ditampilkan saat koneksi terputus. */ }
    }
    void refresh();
    const timer = window.setInterval(refresh, 3_000);
    return () => { active = false; window.clearInterval(timer); };
  }, []);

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
    if (jobsResponse.ok) setJobs((await jobsResponse.json()).jobs ?? []);
  }

  async function openJob(job: SermonJob) {
    try {
      const response = await fetch(`/api/jobs/${job.id}`);
      const detail = await response.json();
      if (!response.ok) throw new Error(detail.message);
      setSelected(detail);
      setDraft(detail.result?.summary ?? null);
      setDetailMessage("");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Detail tidak dapat dibuka.");
    }
  }

  useEffect(() => {
    if (!selected || selected.result || selected.job.error) return;
    const id = selected.job.id;
    const timer = window.setInterval(async () => {
      const response = await fetch(`/api/jobs/${id}`).catch(() => null);
      if (!response?.ok) return;
      const detail = await response.json() as SermonJobDetail;
      setSelected(detail);
      if (detail.result) setDraft(detail.result.summary);
    }, 2_000);
    return () => window.clearInterval(timer);
  }, [selected]);

  async function saveSummary() {
    if (!selected || !draft) return null;
    setDetailMessage("Menyimpan perubahan…");
    const response = await fetch(`/api/jobs/${selected.job.id}/summary`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(draft),
    });
    const detail = await response.json();
    if (!response.ok) throw new Error(detail.message);
    setSelected(detail);
    setDraft(detail.result.summary);
    setDetailMessage("Perubahan tersimpan. Persetujuan lama dibatalkan bila isi berubah.");
    return detail as SermonJobDetail;
  }

  async function approveSummary() {
    if (!selected || !draft) return;
    try {
      const saved = await saveSummary();
      const response = await fetch(`/api/jobs/${saved?.job.id ?? selected.job.id}/approve`, { method: "POST" });
      const detail = await response.json();
      if (!response.ok) throw new Error(detail.message);
      setSelected(detail);
      setDraft(detail.result.summary);
      setDetailMessage("Rangkuman disetujui dan siap dibagikan.");
    } catch (error) {
      setDetailMessage(error instanceof Error ? error.message : "Persetujuan gagal.");
    }
  }

  async function shareToGroup() {
    if (!selected?.result || selected.job.reviewStatus !== "approved") return;
    const text = selected.result.summary.whatsappText;
    if (navigator.share) {
      await navigator.share({ title: selected.result.summary.title, text }).catch(() => undefined);
    } else {
      window.open(`https://wa.me/?text=${encodeURIComponent(text)}`, "_blank", "noopener,noreferrer");
    }
  }

  async function sendAutomatically() {
    if (!selected) return;
    setDetailMessage("Mengirim melalui WhatsApp Cloud API…");
    try {
      const response = await fetch(`/api/jobs/${selected.job.id}/share/whatsapp`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ destination }),
      });
      const body = await response.json();
      if (!response.ok) throw new Error(body.message);
      setDetailMessage(`Pesan terkirim. ID: ${body.messageId}`);
    } catch (error) {
      setDetailMessage(error instanceof Error ? error.message : "Pengiriman gagal.");
    }
  }

  async function retryJob() {
    if (!selected) return;
    const response = await fetch(`/api/jobs/${selected.job.id}/retry`, { method: "POST" });
    const body = await response.json();
    if (!response.ok) return setDetailMessage(body.message);
    setSelected({ job: body.job, result: null });
    setDraft(null);
    setDetailMessage("Pemrosesan dimulai ulang.");
  }

  async function deleteSelectedJob() {
    if (!selected || !window.confirm("Hapus job, rangkuman, dan audio yang masih tersimpan? Tindakan ini tidak dapat dibatalkan.")) return;
    const response = await fetch(`/api/jobs/${selected.job.id}`, { method: "DELETE" });
    if (!response.ok) return setDetailMessage("Rekaman gagal dihapus.");
    setJobs((current) => current.filter((job) => job.id !== selected.job.id));
    setSelected(null);
    setDraft(null);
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

    const data = new FormData(form);
    data.set("audio", selectedAudio);
    setSubmitting(true);
    setMessage("");
    try {
      const response = await fetch("/api/jobs", { method: "POST", body: data });
      const body = await response.json();
      if (!response.ok) throw new Error(body.message);
      setJobs((current) => [body.job, ...current]);
      setMessage("Rekaman berhasil masuk antrean pemrosesan.");
      setAudioBlob(null);
      setFile(null);
      setRecorderState("idle");
      setSeconds(0);
      form.reset();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Upload gagal.");
    } finally {
      setSubmitting(false);
    }
  }

  if (authState === "checking") return <main className="auth-page"><div className="auth-card"><span className="brand">F/R</span><p>Menyiapkan ruang kerja…</p></div></main>;

  if (authState === "required") return <main className="auth-page"><form className="auth-card" onSubmit={login}>
    <span className="brand">F/R</span><p className="eyebrow">Ruang kerja privat</p><h1>Selamat datang kembali.</h1>
    <label>Kata sandi<input name="password" type="password" autoComplete="current-password" required autoFocus /></label>
    <button className="submit">MASUK →</button>{loginError && <p className="message">{loginError}</p>}
  </form></main>;

  return (
    <main>
      <header className="masthead">
        <a className="brand" href="#top" aria-label="Firman Ringkas">F/R</a>
        <p>AI sermon intelligence</p>
        <span className="edition">BETA · ID</span>
      </header>

      <section className="hero" id="top">
        <p className="eyebrow">Dari suara menjadi pesan yang dapat dibawa pulang</p>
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
            {message && <p className="message" role="status">{message}</p>}
          </div>
        </form>
      </section>

      <section className="jobs">
        <div className="section-heading"><span>02</span><h2>Ruang kerja</h2><p>{jobs.length} rekaman</p></div>
        {jobs.length === 0 ? <div className="empty"><b>Belum ada rekaman.</b><p>Rekaman pertama Anda akan tampil di sini dan bergerak melalui proses transkripsi, pemilahan, serta rangkuman.</p></div> : (
          <div className="job-list">{jobs.map((job) => <article className="job" key={job.id} onClick={() => void openJob(job)} tabIndex={0} onKeyDown={(event) => event.key === "Enter" && void openJob(job)}>
            <div><small>{new Date(job.serviceDate).toLocaleDateString("id-ID", { day: "numeric", month: "long", year: "numeric" })}</small><h3>{job.title}</h3><p>{job.speakerHint || "Pembicara akan dideteksi"}</p></div>
            <div className="status"><span>{job.progress}%</span><progress value={job.progress} max="100" /><b>{statusLabel[job.status]}</b></div>
          </article>)}</div>
        )}
      </section>

      {selected && <div className="detail-backdrop" role="presentation" onMouseDown={() => setSelected(null)}>
        <section className="detail" role="dialog" aria-modal="true" aria-labelledby="detail-title" onMouseDown={(event) => event.stopPropagation()}>
          <button className="detail-close" onClick={() => { setSelected(null); setDraft(null); }} aria-label="Tutup">×</button>
          <p className="eyebrow">Hasil analisis · {statusLabel[selected.job.status]}</p>
          {selected.job.analysisProvider === "mock" && <div className="mock-warning"><b>MODE SIMULASI</b><span>Ini bukan transkripsi audio. Aktifkan Gemini dan unggah ulang rekaman.</span></div>}
          <h2 id="detail-title">{selected.result?.summary.title || selected.job.title}</h2>
          {selected.job.error && <div className="error-box"><b>Pemrosesan belum berhasil</b><p>{selected.job.error}</p><button className="button-outline" onClick={() => void retryJob()}>COBA LAGI</button></div>}
          {!selected.result && !selected.job.error && <div className="processing-box"><progress value={selected.job.progress} max="100" /><p>{selected.job.progress}% · Anda boleh menutup panel ini. Pemrosesan tetap berjalan.</p></div>}
          {selected.result && draft && <>
            <div className={`review-state ${selected.job.reviewStatus}`}><b>{selected.job.reviewStatus === "approved" ? "✓ SUDAH DISETUJUI" : "MENUNGGU PERSETUJUAN"}</b><span>Periksa isi dan timestamp sebelum dibagikan.</span></div>
            {selected.job.reviewStatus === "pending" && <button className="reprocess-link" onClick={() => void retryJob()}>Hasil tidak lengkap? Proses ulang audio</button>}
            <label className="editor-field">Judul rangkuman<input value={draft.title} onChange={(event) => setDraft({ ...draft, title: event.target.value })} /></label>
            <div className="theme"><span>Tema utama</span><p>{selected.result.summary.mainTheme}</p></div>
            <label className="editor-field">Tema utama<textarea value={draft.mainTheme} onChange={(event) => setDraft({ ...draft, mainTheme: event.target.value })} /></label>
            <h3>Poin-poin penting</h3>
            <ol className="key-points">{draft.keyPoints.map((item, index) => <li key={index}>
              <input aria-label={`Poin ${index + 1}`} value={item.point} onChange={(event) => setDraft({ ...draft, keyPoints: draft.keyPoints.map((point, pointIndex) => pointIndex === index ? { ...point, point: event.target.value } : point) })} />
              <textarea aria-label={`Penjelasan poin ${index + 1}`} value={item.explanation} onChange={(event) => setDraft({ ...draft, keyPoints: draft.keyPoints.map((point, pointIndex) => pointIndex === index ? { ...point, explanation: event.target.value } : point) })} />
              <small>{item.sourceTimestamps.join(" · ")}</small>
            </li>)}</ol>
            {!!selected.result.summary.scriptureReferences.length && <><h3>Referensi Alkitab</h3><div className="scriptures">{selected.result.summary.scriptureReferences.map((item) => <span key={item.reference}>{item.reference}{!item.explicitlyMentioned && " (?)"}</span>)}</div></>}
            <h3>Siap dibagikan</h3>
            <textarea className="whatsapp-copy" value={draft.whatsappText} onChange={(event) => setDraft({ ...draft, whatsappText: event.target.value })} />
            <div className="review-actions"><button className="button-outline" onClick={() => void saveSummary()}>SIMPAN DRAF</button><button className="submit" onClick={() => void approveSummary()}>SETUJUI RANGKUMAN</button></div>
            {detailMessage && <p className="message" role="status">{detailMessage}</p>}
            <div className="share-panel">
              <button className="whatsapp-button" disabled={selected.job.reviewStatus !== "approved"} onClick={() => void shareToGroup()}>BAGIKAN KE GRUP WHATSAPP</button>
              <p>Membuka pemilih WhatsApp; Anda menentukan grup tujuan. Ini jalur yang paling kompatibel untuk grup biasa.</p>
              <div className="automatic-share"><input value={destination} onChange={(event) => setDestination(event.target.value)} placeholder="Nomor tujuan, contoh 62812…" /><button disabled={selected.job.reviewStatus !== "approved"} onClick={() => void sendAutomatically()}>KIRIM OTOMATIS</button></div>
              <small>Pengiriman otomatis memakai Cloud API resmi dan memerlukan akun serta penerima yang memenuhi kebijakan Meta.</small>
            </div>
            <details><summary>Lihat transkrip dan klasifikasi</summary><div className="segments">{selected.result.segments.map((segment, index) => <div className={segment.relevantToSermon ? "relevant" : "excluded"} key={`${segment.startSeconds}-${index}`}>
              <time>{formatDuration(Math.round(segment.startSeconds))}</time><b>{segment.speaker}</b><em>{segment.type}</em><p>{segment.text}</p>
            </div>)}</div></details>
          </>}
          <button className="danger-link" onClick={() => void deleteSelectedJob()}>Hapus rekaman dan seluruh hasilnya</button>
        </section>
      </div>}

      <footer><b>FIRMAN RINGKAS</b><p>Dibangun untuk menjaga pesan, bukan menggantikannya.</p><span>Privasi · Persetujuan · Akurasi</span></footer>
    </main>
  );
}
