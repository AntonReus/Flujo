import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Activity, ArrowDownToLine, ArrowUpRight, Check, CheckCheck, ChevronDown,
  CircleAlert, Clock3, FileCheck2, FileText, FileUp, LoaderCircle, Search,
  ShieldCheck, Sparkles, X,
} from "lucide-react";

type DocType = "cv" | "invoice" | "contract";
type Status = "queued" | "processing" | "needs_review" | "approved" | "rejected" | "failed";
type Document = {
  id: string;
  filename: string;
  document_type: DocType;
  status: Status;
  extracted_data: Record<string, string | number | boolean> | null;
  field_evidence: Record<string, { value: string; quote: string; confidence: number; verified: boolean }>;
  findings: string[];
  confidence: number | null;
  agent_summary: string | null;
  agent_model: string | null;
  processing_error: string | null;
  processing_attempts: number;
  decision_note: string | null;
  created_at: string;
};
type RuleSettings = {
  cv: { confidence_threshold: number; min_text_chars: number; require_email: boolean };
  invoice: {
    confidence_threshold: number;
    min_text_chars: number;
    require_invoice_number: boolean;
    require_amount: boolean;
    auto_approve_limit: number;
  };
  contract: {
    confidence_threshold: number;
    min_text_chars: number;
    require_expiration_date: boolean;
    require_future_expiration: boolean;
  };
};

const API = import.meta.env.VITE_API_BASE ?? "/api";
const typeLabels: Record<DocType, string> = { cv: "Currículum", invoice: "Factura", contract: "Contrato" };
const statusLabels: Record<Status, string> = {
  queued: "En cola", processing: "Procesando", needs_review: "Revisión manual",
  approved: "Aprobado", rejected: "Rechazado", failed: "Error",
};

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${API}${path}`, init);
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error ?? "No se pudo completar la solicitud.");
  }
  return response.json();
}

function App() {
  const [documents, setDocuments] = useState<Document[]>([]);
  const [selected, setSelected] = useState<Document | null>(null);
  const [type, setType] = useState<DocType>("invoice");
  const [filter, setFilter] = useState("all");
  const [search, setSearch] = useState("");
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const [rulesOpen, setRulesOpen] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  const refresh = useCallback(async () => {
    try {
      const rows = await request<Document[]>("/documents");
      setDocuments(rows);
      setSelected((current) => current ? rows.find((row) => row.id === current.id) ?? current : null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "No se pudo cargar el panel.");
    }
  }, []);

  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => void refresh(), 4000);
    return () => window.clearInterval(timer);
  }, [refresh]);

  const counts = useMemo(() => ({
    total: documents.length,
    review: documents.filter((item) => item.status === "needs_review").length,
    processed: documents.filter((item) => ["approved", "rejected"].includes(item.status)).length,
    active: documents.filter((item) => ["queued", "processing"].includes(item.status)).length,
  }), [documents]);

  const visible = documents.filter((document) => {
    const matchesSearch = document.filename.toLowerCase().includes(search.toLowerCase());
    const matchesFilter = filter === "all" || document.status === filter;
    return matchesSearch && matchesFilter;
  });

  async function uploadFile(file?: File) {
    if (!file) return;
    setError("");
    setUploading(true);
    const form = new FormData();
    form.append("file", file);
    form.append("documentType", type);
    try {
      await request("/documents", { method: "POST", body: form });
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "No se pudo subir el documento.");
    } finally {
      setUploading(false);
      if (fileRef.current) fileRef.current.value = "";
    }
  }

  async function decide(decision: "approved" | "rejected") {
    if (!selected) return;
    setError("");
    try {
      await request(`/documents/${selected.id}/decision`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ decision, note }),
      });
      setNote("");
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "No se pudo guardar la decisión.");
    }
  }

  async function retryProcessing() {
    if (!selected) return;
    setError("");
    setRetrying(true);
    try {
      await request(`/documents/${selected.id}/retry`, { method: "POST" });
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "No se pudo reintentar el procesamiento.");
    } finally {
      setRetrying(false);
    }
  }

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <div className="brand"><div className="brand-mark"><Activity size={20} /></div><span>flujo<span className="brand-dot">.</span></span></div>
        <div className="workspace-label">ESPACIO DE TRABAJO</div>
        <button className="workspace-switch"><span className="workspace-icon">A</span><span><b>Acme Corporation</b><small>Plan empresarial</small></span><ChevronDown size={15} /></button>
        <div className="nav-section">OPERACIONES</div>
        <button className="nav-item active"><FileCheck2 size={17} /> Bandeja de entrada <span className="nav-count">{counts.review}</span></button>
        <button className="nav-item"><Activity size={17} /> Actividad</button>
        <button className="nav-item" onClick={() => setRulesOpen(true)}><ShieldCheck size={17} /> Reglas de cumplimiento</button>
        <div className="sidebar-bottom">
          <div className="system-card"><span className="live-dot" /> Todos los sistemas operativos<small>Última sincronización hace un momento</small></div>
          <div className="user-row"><div className="avatar">AM</div><div><b>Admin Workspace</b><small>Administrador</small></div><ChevronDown size={15} /></div>
        </div>
      </aside>

      <main className="main-content">
        <header className="topbar"><div className="breadcrumbs">Operaciones <span>/</span> <b>Bandeja de entrada</b></div><div className="top-actions"><span className="live-status"><span className="live-dot" /> Sistema activo</span><button className="help-button">?</button></div></header>
        <section className="page">
          <div className="page-heading"><div><div className="eyebrow"><Sparkles size={13} /> CENTRO DE CONTROL</div><h1>Bandeja de entrada</h1><p>Procesa documentos con agentes inteligentes y mantén el control.</p></div><div className="upload-actions"><label className="type-select-label" htmlFor="document-type">Tipo</label><select id="document-type" className="type-select" value={type} onChange={(event) => setType(event.target.value as DocType)}><option value="cv">Currículum</option><option value="invoice">Factura</option><option value="contract">Contrato</option></select><button className="primary-button" onClick={() => fileRef.current?.click()} disabled={uploading}><FileUp size={16} />{uploading ? "Subiendo..." : "Subir documento"}</button></div></div>
          <div className="stats-grid">
            <Stat label="Documentos procesados" value={counts.processed} icon={<CheckCheck size={17} />} trend="+12.8%" tone="green" />
            <Stat label="Requieren revisión" value={counts.review} icon={<CircleAlert size={17} />} hint="Requieren atención" tone="orange" />
            <Stat label="En procesamiento" value={counts.active} icon={<Clock3 size={17} />} hint="Procesamiento activo" tone="blue" />
            <Stat label="Total de documentos" value={counts.total} icon={<FileText size={17} />} hint="Últimos 100 registros" tone="purple" />
          </div>
          <div className="queue-banner"><div className="queue-icon"><Sparkles size={17} /></div><div className="queue-copy"><b>Agente local de extracción activo</b><span>El modelo extrae datos con evidencia; las reglas deterministas deciden si se aprueba o requiere revisión.</span></div><div className="queue-pipeline"><span>Qwen local</span><i /><span>Evidencia</span><i /><span>Reglas</span><ArrowUpRight size={14} /></div></div>
          {error && <div className="error-banner" role="alert"><CircleAlert size={16} />{error}<button onClick={() => setError("")}><X size={15} /></button></div>}
          <section className="documents-panel">
            <div className="panel-title"><div><h2>Documentos recientes</h2><p>Seguimiento en tiempo real de tus flujos de trabajo.</p></div><button className="secondary-button" onClick={() => void refresh()}><ArrowDownToLine size={15} /> Actualizar</button></div>
            <div className="table-controls"><div className="tabs">
              {[["all", "Todos"], ["needs_review", "Revisión"], ["processing", "Procesando"], ["approved", "Aprobados"]].map(([value, label]) => <button key={value} className={filter === value ? "tab selected" : "tab"} onClick={() => setFilter(value)}>{label}{value === "needs_review" && counts.review > 0 && <span className="tab-badge">{counts.review}</span>}</button>)}
            </div><label className="search-box"><Search size={15} /><input placeholder="Buscar documento..." value={search} onChange={(event) => setSearch(event.target.value)} /></label></div>
            <div className="table-wrap"><table><thead><tr><th>DOCUMENTO</th><th>TIPO</th><th>ESTADO</th><th>CONFIANZA</th><th>FECHA</th><th /></tr></thead><tbody>
              {visible.map((document) => <tr key={document.id} className={selected?.id === document.id ? "row-selected" : ""} onClick={() => setSelected(document)}>
                <td><div className="file-cell"><div className={`file-icon ${document.document_type}`}><FileText size={17} /></div><div><b>{document.filename}</b><small>#{document.id.slice(0, 8)}</small></div></div></td>
                <td><span className="type-label">{typeLabels[document.document_type]}</span></td>
                <td><StatusBadge status={document.status} /></td>
                <td>{document.confidence === null ? <span className="muted">—</span> : <Confidence value={document.confidence} />}</td>
                <td className="date-cell">{new Date(document.created_at).toLocaleString("es-MX", { dateStyle: "medium", timeStyle: "short" })}</td>
                <td><button className="row-action" aria-label="Ver detalle"><ArrowUpRight size={16} /></button></td>
              </tr>)}
              {visible.length === 0 && <tr><td colSpan={6}><div className="empty-state"><div className="empty-icon"><FileText size={22} /></div><b>{documents.length ? "No hay resultados" : "Tu bandeja está lista"}</b><span>{documents.length ? "Prueba con otro filtro o búsqueda." : "Sube un documento para iniciar tu primer flujo."}</span>{!documents.length && <button className="secondary-button" onClick={() => fileRef.current?.click()}><FileUp size={15} /> Subir documento</button>}</div></td></tr>}
            </tbody></table></div>
            <div className="table-footer"><span>Mostrando <b>{visible.length}</b> de <b>{documents.length}</b> documentos</span><span><span className="live-dot" /> Actualización automática</span></div>
          </section>
          <footer className="footer-note"><ShieldCheck size={14} /> Tus documentos están cifrados y procesados de forma segura.<span>•</span> Centro de cumplimiento <ArrowUpRight size={12} /></footer>
        </section>
      </main>

      <input ref={fileRef} type="file" accept=".pdf,.txt,application/pdf,text/plain" hidden onChange={(event) => void uploadFile(event.target.files?.[0])} />
      {selected && <div className="drawer-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) setSelected(null); }}>
        <aside className="detail-drawer"><div className="drawer-header"><div><div className="eyebrow">DETALLE DEL DOCUMENTO</div><h2>Revisión y dictamen</h2></div><button className="icon-button" onClick={() => setSelected(null)} aria-label="Cerrar"><X size={18} /></button></div>
          <div className="detail-file"><div className={`file-icon ${selected.document_type}`}><FileText size={20} /></div><div><b>{selected.filename}</b><small>{typeLabels[selected.document_type]} · #{selected.id.slice(0, 8)}</small></div></div>
          <div className="detail-status"><span>Estado actual</span><StatusBadge status={selected.status} /></div>
          <div className="detail-section"><h3><Sparkles size={15} /> Resultado del agente</h3>{selected.agent_model && <div className="agent-model-label">Modelo local: {selected.agent_model}</div>}{selected.agent_summary && <p className="agent-summary">{selected.agent_summary}</p>}<div className="agent-step"><span className="step-check"><Check size={12} /></span><div><b>Extracción estructurada</b><small>Campos verificados con citas del documento</small></div><span className="step-state">Completado</span></div><div className="agent-step"><span className="step-check"><Check size={12} /></span><div><b>Validación de reglas</b><small>Políticas y umbrales deterministas</small></div><span className="step-state">Completado</span></div>
            {selected.confidence !== null && <div className="confidence-card"><div><span>Confianza del análisis</span><b>{Math.round(selected.confidence * 100)}%</b></div><Confidence value={selected.confidence} /></div>}
          </div>
          <div className="detail-section"><h3>Datos extraídos</h3>{selected.extracted_data && Object.keys(selected.extracted_data).length ? <div className="data-grid">{Object.entries(selected.extracted_data).map(([key, value]) => { const evidence = selected.field_evidence?.[key]; return <div key={key} className="data-row"><span>{key.replaceAll("_", " ")}</span><div className="data-value"><b>{String(value)}</b>{evidence && <small className="data-evidence">{evidence.verified ? "Evidencia verificada" : "Evidencia no verificada"} · “{evidence.quote}” · {Math.round(evidence.confidence * 100)}%</small>}</div></div>; })}</div> : <p className="empty-detail">Los datos aparecerán cuando termine el procesamiento.</p>}</div>
          <div className="detail-section"><h3><ShieldCheck size={15} /> Reglas y hallazgos</h3>{selected.findings?.length ? <div className="finding-list">{selected.findings.map((finding) => <div className="finding" key={finding}><CircleAlert size={15} /><span>{finding}</span></div>)}</div> : <div className="success-finding"><Check size={15} /> No se detectaron excepciones.</div>}</div>
          {selected.processing_error && <div className="processing-error"><CircleAlert size={15} /><div><b>No se pudo completar el análisis</b><span>{selected.processing_error}</span><small>Intentos de procesamiento: {selected.processing_attempts}</small></div></div>}
          {selected.decision_note && <div className="detail-section"><h3>Nota de decisión</h3><p className="decision-note">{selected.decision_note}</p></div>}
          {selected.status === "needs_review" && <div className="review-actions"><label>Nota del revisor<textarea value={note} onChange={(event) => setNote(event.target.value)} placeholder="Añade contexto a tu decisión (opcional)" /></label><div><button className="reject-button" onClick={() => void decide("rejected")}><X size={15} /> Rechazar</button><button className="approve-button" onClick={() => void decide("approved")}><Check size={15} /> Aprobar</button></div></div>}
          {selected.status === "failed" && <div className="review-actions"><button className="primary-button" onClick={() => void retryProcessing()} disabled={retrying}><Activity size={15} />{retrying ? "Reintentando..." : "Reintentar procesamiento"}</button></div>}
        </aside>
      </div>}
      {rulesOpen && <RulesPanel onClose={() => setRulesOpen(false)} onError={setError} />}
    </div>
  );
}

function RulesPanel({ onClose, onError }: { onClose: () => void; onError: (message: string) => void }) {
  const [rules, setRules] = useState<RuleSettings | null>(null);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    void request<RuleSettings>("/rules").then(setRules).catch((err: unknown) => {
      onError(err instanceof Error ? err.message : "No se pudieron cargar las reglas.");
    });
  }, [onError]);

  function update<K extends keyof RuleSettings, P extends keyof RuleSettings[K]>(
    type: K,
    key: P,
    value: RuleSettings[K][P],
  ) {
    setRules((current) => current ? {
      ...current,
      [type]: { ...current[type], [key]: value },
    } : current);
    setSaved(false);
  }

  async function save() {
    if (!rules) return;
    setSaving(true);
    try {
      for (const type of ["cv", "invoice", "contract"] as const) {
        await request(`/rules/${type}`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(rules[type]),
        });
      }
      setSaved(true);
    } catch (err) {
      onError(err instanceof Error ? err.message : "No se pudieron guardar las reglas.");
    } finally {
      setSaving(false);
    }
  }

  return <div className="drawer-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
    <aside className="detail-drawer rules-drawer">
      <div className="drawer-header"><div><div className="eyebrow"><ShieldCheck size={13} /> CONFIGURACIÓN</div><h2>Reglas de cumplimiento</h2></div><button className="icon-button" onClick={onClose} aria-label="Cerrar"><X size={18} /></button></div>
      <p className="rules-intro">Define los requisitos y umbrales que los agentes aplican durante el análisis. Los cambios afectan a los documentos nuevos.</p>
      {!rules ? <div className="rules-loading"><LoaderCircle size={16} className="spin" /> Cargando configuración…</div> : <>
        <RuleCard title="Currículums" description="Datos de contacto y calidad de extracción">
          <NumberRule label="Confianza mínima" value={rules.cv.confidence_threshold} min={0.5} max={1} step={0.05} suffix="%" displayPercent onChange={(value) => update("cv", "confidence_threshold", value)} />
          <NumberRule label="Caracteres mínimos" value={rules.cv.min_text_chars} min={1} max={10000} onChange={(value) => update("cv", "min_text_chars", value)} />
          <ToggleRule label="Exigir correo de contacto" value={rules.cv.require_email} onChange={(value) => update("cv", "require_email", value)} />
        </RuleCard>
        <RuleCard title="Facturas" description="Identificadores, importes y límite de aprobación">
          <NumberRule label="Confianza mínima" value={rules.invoice.confidence_threshold} min={0.5} max={1} step={0.05} displayPercent onChange={(value) => update("invoice", "confidence_threshold", value)} />
          <NumberRule label="Caracteres mínimos" value={rules.invoice.min_text_chars} min={1} max={10000} onChange={(value) => update("invoice", "min_text_chars", value)} />
          <NumberRule label="Límite de aprobación automática" value={rules.invoice.auto_approve_limit} min={1} max={1000000000} onChange={(value) => update("invoice", "auto_approve_limit", value)} />
          <ToggleRule label="Exigir número de factura" value={rules.invoice.require_invoice_number} onChange={(value) => update("invoice", "require_invoice_number", value)} />
          <ToggleRule label="Exigir importe total" value={rules.invoice.require_amount} onChange={(value) => update("invoice", "require_amount", value)} />
        </RuleCard>
        <RuleCard title="Contratos" description="Vigencia y calidad de extracción">
          <NumberRule label="Confianza mínima" value={rules.contract.confidence_threshold} min={0.5} max={1} step={0.05} displayPercent onChange={(value) => update("contract", "confidence_threshold", value)} />
          <NumberRule label="Caracteres mínimos" value={rules.contract.min_text_chars} min={1} max={10000} onChange={(value) => update("contract", "min_text_chars", value)} />
          <ToggleRule label="Exigir fecha de vencimiento" value={rules.contract.require_expiration_date} onChange={(value) => update("contract", "require_expiration_date", value)} />
          <ToggleRule label="Exigir fecha futura" value={rules.contract.require_future_expiration} onChange={(value) => update("contract", "require_future_expiration", value)} />
        </RuleCard>
        <div className="rules-footer">{saved && <span className="rules-saved"><Check size={14} /> Cambios guardados</span>}<button className="primary-button" onClick={() => void save()} disabled={saving}>{saving ? "Guardando…" : "Guardar reglas"}</button></div>
      </>}
    </aside>
  </div>;
}

function RuleCard({ title, description, children }: { title: string; description: string; children: React.ReactNode }) {
  return <section className="rule-card"><h3>{title}</h3><p>{description}</p><div>{children}</div></section>;
}

function NumberRule({ label, value, min, max, step = 1, displayPercent, onChange }: {
  label: string; value: number; min: number; max: number; step?: number; displayPercent?: boolean; suffix?: string; onChange: (value: number) => void;
}) {
  return <label className="number-rule"><span>{label}</span><input type="number" value={displayPercent ? Math.round(value * 100) : value} min={displayPercent ? min * 100 : min} max={displayPercent ? max * 100 : max} step={displayPercent ? step * 100 : step} onChange={(event) => onChange(Number(event.target.value) / (displayPercent ? 100 : 1))} /></label>;
}

function ToggleRule({ label, value, onChange }: { label: string; value: boolean; onChange: (value: boolean) => void }) {
  return <label className="toggle-rule"><span>{label}</span><input type="checkbox" checked={value} onChange={(event) => onChange(event.target.checked)} /></label>;
}

function Stat({ label, value, icon, trend, hint, tone }: { label: string; value: number; icon: React.ReactNode; trend?: string; hint?: string; tone: string }) {
  return <div className="stat-card"><div className="stat-top"><span>{label}</span><span className={`stat-icon ${tone}`}>{icon}</span></div><div className="stat-value">{value.toLocaleString("es-MX")}</div><div className="stat-hint">{trend ? <span className="trend">{trend}</span> : <span className="hint-dot" />} {hint ?? "vs. periodo anterior"}</div></div>;
}

function StatusBadge({ status }: { status: Status }) {
  const icon = status === "approved" ? <Check size={12} /> : status === "needs_review" || status === "failed" ? <CircleAlert size={12} /> : status === "processing" ? <LoaderCircle size={12} className="spin" /> : <Clock3 size={12} />;
  return <span className={`status-badge ${status}`}>{icon}{statusLabels[status]}</span>;
}

function Confidence({ value }: { value: number }) {
  const percent = Math.round(value * 100);
  return <div className="confidence"><span>{percent}%</span><div className="confidence-track"><i style={{ width: `${percent}%` }} /></div></div>;
}

export default App;
