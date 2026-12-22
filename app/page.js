"use client";
import Icon from "./icons";
import { useState } from "react";
import { BUDGETS, validateLead } from "@/lib/validation";

const EMPTY = { name: "", email: "", phone: "", company: "", budget: "", message: "", website: "" };

export default function Home() {
  const [form, setForm] = useState(EMPTY);
  const [errors, setErrors] = useState({});
  const [status, setStatus] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [menu, setMenu] = useState(false);

  const set = (k) => (e) => setForm((prev) => ({ ...prev, [k]: e.target.value }));

  async function submit(e) {
    e.preventDefault();
    if (submitting) return;
    const v = validateLead(form); // browser-side validation
    setErrors(v.errors);
    if (!v.ok) return;
    setSubmitting(true);
    setStatus("Sending...");
    try {
      const res = await fetch("/api/leads", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(form),
      });
      const json = await res.json();
      if (res.ok) {
        setStatus("Thanks! We'll contact you soon.");
        setForm(EMPTY);
      } else {
        setErrors(json.errors || {});
        setStatus(json.error || "Please fix the errors.");
      }
    } catch {
      setStatus("Network error. Please try again.");
    } finally {
      setSubmitting(false);
    }
  }

  const field = (k, label, type = "text", hint) => {
    const Tag = type === "area" ? "textarea" : "input";
    return (
      <div className={`field ${type === "area" ? "wide" : ""}`}>
        <label htmlFor={`lead-${k}`}>{label}</label>
        <Tag id={`lead-${k}`} {...(Tag === "input" ? { type } : { rows: 4 })} value={form[k]} onChange={set(k)} placeholder={hint}
          aria-invalid={Boolean(errors[k])} aria-describedby={errors[k] ? `err-${k}` : undefined} />
        {errors[k] && <small id={`err-${k}`} className="err">{errors[k]}</small>}
      </div>
    );
  };
  const sent = status.startsWith("Thanks");

  return (
    <>
      <header className="bar-top"><div className="nav">
        <a className="logo" href="#top"><span className="mark"><Icon name="track" /></span>LeadDesk</a>
        <button className="burger" aria-expanded={menu} aria-controls="menu" onClick={() => setMenu(!menu)}><Icon name="list" /><span className="sr">Menu</span></button>
        <nav id="menu" className={menu ? "open" : ""} onClick={() => setMenu(false)}>
          <div className="links"><a href="#top">Home</a><a href="#features">Features</a><a href="#how">How It Works</a><a href="#enquiry">Contact</a></div>
          <a className="btn alt" href="/admin"><Icon name="lock" />Admin Login</a><a className="btn" href="#enquiry">Submit an Enquiry</a>
        </nav></div></header>
      <main id="top">
        <section className="hero">
          <div className="rise">
            <h1>Every enquiry gets a place, and a next step.</h1>
            <p>LeadDesk captures enquiries, catches repeats and tracks each lead from first message to qualified.</p>
            <a className="btn" href="#enquiry">Submit an Enquiry</a> <a className="btn alt" href="#how">See how it works</a>
          </div>
          <div className="board" aria-hidden="true">
            {["New", "Contacted", "Qualified"].map((c) => <div className="lane" key={c}><b>{c}</b><i /><i /></div>)}
            <span className="token">Your enquiry</span>
          </div>
        </section>
        <section id="features"><h2>What happens to each enquiry</h2>
          <div className="features">{[["capture", "Smart lead capture", "Checks every field, including Indian mobile numbers."],
            ["copy", "Duplicate detection", "Spots a repeat enquiry within 24 hours."],
            ["track", "Lead tracking", "Keeps a timestamped history of each status change."],
            ["shield", "Secure management", "A password-protected dashboard with rate limiting."],
            ["bell", "Qualified-lead alerts", "Sends a webhook when a lead qualifies, with retries."],
            ["list", "CSV export", "Downloads your filtered leads as a spreadsheet."]].map(([i, t, d]) => <article key={t}><Icon name={i} /><h3>{t}</h3><p>{d}</p></article>)}</div>
        </section>
        <section id="how" className="how"><h2>How it works</h2>
          <ol><li>You send an enquiry.</li><li>Our team contacts you.</li><li>The status is updated as the conversation moves.</li></ol></section>
        <section id="enquiry" className="enquiry">
          <div className="pitch"><h2>Tell us what you need</h2><p>Share a few details about your company and budget. Our team will contact you.</p><ul><li><Icon name="check" />All fields are required</li><li><Icon name="check" />Use a 10-digit Indian mobile number</li></ul></div>
          {sent ? (
            <div className="success" role="status"><span>✓</span><p>{status}</p><button className="btn alt" onClick={() => setStatus("")}>Send another enquiry</button></div>
          ) : (
            <form onSubmit={submit} noValidate className="card grid">
              {field("name", "Name", "text", "Your full name")}
              {field("email", "Email", "email", "you@company.com")}
              {field("phone", "Phone (10 digits)", "tel", "Indian mobile number")}
              {field("company", "Company", "text", "Company name")}
              <fieldset className="wide chips" aria-describedby={errors.budget ? "err-budget" : undefined}>
                <legend>Budget</legend>
                {BUDGETS.map((b) => <label key={b}><input type="radio" name="budget" value={b} checked={form.budget === b} onChange={set("budget")} /><span>{b}</span></label>)}
                {errors.budget && <small id="err-budget" className="err">{errors.budget}</small>}
              </fieldset>
              {field("message", "Message", "area", "What are you looking for?")}
              <input name="website" tabIndex={-1} autoComplete="off" value={form.website} onChange={set("website")} style={{ position: "absolute", left: "-9999px" }} aria-hidden="true" />
              <button type="submit" className="btn wide" disabled={submitting}>{submitting && <span className="spin" />}{submitting ? "Sending..." : "Send enquiry"}</button>
              <p className="wide err" aria-live="polite">{status}</p>
            </form>
          )}
        </section>
      </main>
      <footer className="site-footer">
        <div className="foot">
          <div className="foot-brand">
            <a className="logo" href="#top"><span className="mark"><Icon name="track" /></span>LeadDesk</a>
            <p>Captures enquiries, catches repeats and tracks each lead from first message to qualified.</p>
          </div>
          <nav aria-labelledby="foot-nav">
            <h2 id="foot-nav">Quick links</h2>
            <ul><li><a href="#top">Home</a></li><li><a href="#features">Features</a></li><li><a href="#how">How It Works</a></li><li><a href="#enquiry">Contact</a></li></ul>
          </nav>
          <nav aria-labelledby="foot-account">
            <h2 id="foot-account">Account</h2>
            <ul><li><a href="/admin">Admin Login</a></li></ul>
          </nav>
          <p className="foot-legal">© 2026 LeadDesk. All rights reserved.</p>
        </div>
      </footer>
    </>
  );
}
