"use client";
import { useState, useEffect, useCallback, useRef } from "react";
import Icon from "../icons";
import { BUDGETS } from "@/lib/validation";

const STATUSES = ["new", "contacted", "qualified", "lost"];

export default function Admin() {
  const [authed, setAuthed] = useState(null); // null = still checking
  const [password, setPassword] = useState("");
  const [loginError, setLoginError] = useState("");
  const [show, setShow] = useState(false);
  const [signing, setSigning] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [leads, setLeads] = useState([]);
  const [total, setTotal] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [updatingId, setUpdatingId] = useState(null);
  const [q, setQ] = useState("");
  const [debouncedQ, setDebouncedQ] = useState("");
  const [budget, setBudget] = useState("");
  const [status, setStatus] = useState("");
  const abortRef = useRef(null);
  const [view, setView] = useState("overview");
  const [stats, setStats] = useState(null);
  const [toast, setToast] = useState("");
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    const t = setTimeout(() => setDebouncedQ(q), 250);
    return () => clearTimeout(t);
  }, [q]);

  const params = new URLSearchParams({ q: debouncedQ, budget, status }).toString();

  const load = useCallback(async () => {
    if (abortRef.current) abortRef.current.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setLoadError("");
    setLoading(true);
    try {
      const res = await fetch(`/api/admin/leads?${params}`, { signal: controller.signal });
      if (res.status === 401) {
        setAuthed(false);
        return;
      }
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        setLoadError(err.error || "Failed to load leads.");
        setLoading(false);
        setAuthed(true);
        return;
      }
      const json = await res.json();
      setLeads(Array.isArray(json.leads) ? json.leads : []);
      setTotal(typeof json.total === "number" ? json.total : (json.leads?.length || 0));
      setHasMore(Boolean(json.hasMore));
      setAuthed(true);
      setLoading(false);
    } catch (e) {
      if (e.name !== "AbortError") {
        setLoading(false);
        setLoadError("Network error while loading leads.");
        setAuthed((prev) => (prev === null ? false : prev));
      }
    }
  }, [params]);

  useEffect(() => {
    load();
    return () => {
      if (abortRef.current) abortRef.current.abort();
    };
  }, [load]);

  // Real counts: each query reads `total` from the existing list API.
  const loadStats = useCallback(async () => {
    try {
      const count = async (p) => {
        const r = await fetch(`/api/admin/leads?limit=1&${new URLSearchParams(p)}`);
        if (!r.ok) throw new Error();
        return (await r.json()).total;
      };
      const [all, byStatus, byBudget] = await Promise.all([
        count({}),
        Promise.all(STATUSES.map(async (s) => [s, await count({ status: s })])),
        Promise.all(BUDGETS.map(async (b) => [b, await count({ budget: b })])),
      ]);
      setStats({ all, byStatus, byBudget });
    } catch {
      setStats(null);
    }
  }, []);
  useEffect(() => { if (authed) loadStats(); }, [authed, loadStats]);
  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(""), 2500);
    return () => clearTimeout(t);
  }, [toast]);

  async function login(e) {
    e.preventDefault();
    setLoginError("");
    setSigning(true);
    try {
      const res = await fetch("/api/admin/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password }),
      });
      if (res.ok) {
        setPassword("");
        load();
      } else {
        setLoginError(res.status === 401 ? "Wrong password. Try again." : res.status === 429 ? "Too many attempts. Try again later." : "Could not sign in. Try again shortly.");
      }
    } catch {
      setLoginError("Network error. Please try again.");
    } finally {
      setSigning(false);
    }
  }

  async function logout() {
    try {
      await fetch("/api/admin/logout", { method: "POST" });
    } finally {
      setAuthed(false);
      setLeads([]);
      setTotal(0);
      setHasMore(false);
      setLoadError("");
    }
  }

  async function changeStatus(id, newStatus) {
    setUpdatingId(id);
    setLoadError("");
    try {
      const res = await fetch(`/api/admin/leads/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: newStatus }),
      });
      if (res.status === 401) {
        setAuthed(false);
        return;
      }
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        setLoadError(err.error || "Failed to update lead status.");
        return;
      }
      await load();
      loadStats();
      setToast(`Status changed to ${newStatus}`);
    } catch {
      setLoadError("Network error while updating status.");
    } finally {
      setUpdatingId(null);
    }
  }

  if (authed === null) return <div className="center"><span className="spin" /> Loading...</div>;

  if (!authed) {
    return (
      <main className="auth">
        <div className="brand"><a className="logo" href="/"><span className="mark"><Icon name="track" /></span>LeadDesk</a><h2>Your leads, from first enquiry to qualified.</h2></div>
        <div className="center">
          <form onSubmit={login} className="card login rise">
            <h1>Admin login</h1>
            <div className="field"><label htmlFor="pw">Password</label>
              <div className="pw"><input id="pw" type={show ? "text" : "password"} autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} />
                <button type="button" aria-pressed={show} onClick={() => setShow(!show)}>{show ? "Hide" : "Show"}</button></div></div>
            {loginError && <p className="alert" role="alert">{loginError}</p>}
            <button type="submit" className="btn" disabled={signing}>{signing && <span className="spin" />}{signing ? "Signing in..." : "Log in"}</button>
            <a href="/">Back to website</a>
          </form>
        </div>
      </main>
    );
  }

  const go = (v) => { setView(v); setQ(""); setBudget(""); setStatus(v === "qualified" ? "qualified" : ""); };
  const titles = { overview: "Overview", all: "All leads", qualified: "Qualified leads" };
  const bars = (rows) => rows.map(([k, n]) => (
    <div className="bar" key={k}><span>{k}</span><div><i style={{ width: `${stats.all ? (n / stats.all) * 100 : 0}%` }} /></div><b>{n}</b></div>
  ));

  return (
    <div className="shell">
      <aside>
        <a className="logo" href="/">LeadDesk</a>
        {Object.entries(titles).map(([k, t]) => <button key={k} aria-current={view === k ? "page" : undefined} onClick={() => go(k)}><Icon name={{ overview: "home", all: "list", qualified: "check" }[k]} />{t}</button>)}
        <button className="out" onClick={logout}><Icon name="out" />Log out</button>
      </aside>
      <main key={view} className="rise">
        <div className="top"><h1>{titles[view]}</h1>
          <input aria-label="Search leads" placeholder="Search name, email, phone" value={q} onChange={(e) => { setQ(e.target.value); if (view === "overview") setView("all"); }} />
          <button className="btn alt" onClick={() => { load(); loadStats(); }}>Refresh</button><a className="btn" href={`/api/admin/export?${params}`}>Export CSV</a><span className="avatar" title="Admin">A</span></div>
        {loadError && <p role="alert" className="err">{loadError}</p>}

        {view === "overview" ? (stats ? (
          <>
            <div className="stats">{[["total", stats.all], ...stats.byStatus].map(([k, n]) => <div className={`card ${k}`} key={k}><b>{n}</b><span>{k} leads</span><Icon name={{ total: "list", new: "capture", contacted: "bell", qualified: "check", lost: "out" }[k]} /></div>)}</div>
            <div className="two">
              <section className="card"><h3>By status</h3>{bars(stats.byStatus)}</section>
              <section className="card"><h3>By budget</h3>{bars(stats.byBudget)}</section>
            </div>
            <section className="card"><h3>Recent leads</h3>
              {leads.length ? leads.slice(0, 5).map((l) => <p className="recent" key={l._id}><b>{l.name}</b><span>{l.company}</span><em className={`pill ${l.status}`}>{l.status}</em></p>) : <p>No leads yet. New enquiries appear here.</p>}</section>
          </>
        ) : <div className="skeleton" />) : (
          <>
            <div className="tools">
              <select aria-label="Budget" value={budget} onChange={(e) => setBudget(e.target.value)}><option value="">All budgets</option>{BUDGETS.map((b) => <option key={b}>{b}</option>)}</select>
              {view === "all" && <select aria-label="Status" value={status} onChange={(e) => setStatus(e.target.value)}><option value="">All statuses</option>{STATUSES.map((x) => <option key={x}>{x}</option>)}</select>}
              <span>{hasMore ? `Latest ${leads.length} of ${total}` : `${leads.length} leads`}</span>
            </div>
            {loading && !leads.length ? <div className="skeleton" /> : !leads.length ? <div className="card">No matching leads. Clear the search or filters.</div> : (
              <div className="card table"><table>
                <thead><tr>{["Created", "Lead", "Contact", "Budget", "Message", "Status", "History"].map((h) => <th key={h}>{h}</th>)}</tr></thead>
                <tbody>{leads.map((l) => (
                  <tr key={l._id}>
                    <td>{new Date(l.createdAt).toLocaleString()}</td>
                    <td><b>{l.name}</b><br />{l.company}</td>
                    <td>{l.email}<br />{l.phone}</td>
                    <td>{l.budget}</td>
                    <td>{l.message}</td>
                    <td><select aria-label={`Status of ${l.name}`} className={`pill ${l.status}`} value={l.status} disabled={updatingId === l._id} onChange={(e) => changeStatus(l._id, e.target.value)}>{STATUSES.map((x) => <option key={x}>{x}</option>)}</select></td>
                    <td><details><summary>{(l.statusHistory || []).length} changes</summary>{(l.statusHistory || []).map((h, i) => <div key={i}>{h.status}, {new Date(h.at).toLocaleString()}</div>)}</details></td>
                  </tr>))}</tbody>
              </table></div>
            )}
          </>
        )}
      </main>
      {toast && <div className="toast" role="status">{toast}</div>}
    </div>
  );
}
