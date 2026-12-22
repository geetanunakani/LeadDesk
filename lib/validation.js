// Shared by the browser form AND the server API.
export const BUDGETS = ["Under 50k", "50k - 2L", "2L - 10L", "Above 10L"];

export function normalizePhone(raw) {
  let p = String(raw ?? "").replace(/[\s\-().]/g, "");
  if (/^(\+91|91|0)\d{10}$/.test(p)) p = p.replace(/^(\+91|91|0)/, "");
  return p;
}

export function validateLead(input = {}) {
  const errors = {};
  const name = String(input.name ?? "").trim();
  const email = String(input.email ?? "").trim().toLowerCase();
  const phone = normalizePhone(input.phone);
  const company = String(input.company ?? "").trim();
  const budget = String(input.budget ?? "");
  const message = String(input.message ?? "").trim();

  if (name.length < 2 || name.length > 80) errors.name = "Name must be 2-80 characters";
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) || email.length > 254) errors.email = "Invalid email";
  if (!/^[6-9]\d{9}$/.test(phone)) errors.phone = "Enter a valid 10-digit Indian mobile number";
  if (company.length < 1 || company.length > 100) errors.company = "Company is required (max 100 chars)";
  if (!BUDGETS.includes(budget)) errors.budget = "Pick a budget";
  if (message.length < 5 || message.length > 1000) errors.message = "Message must be 5-1000 characters";

  return { ok: Object.keys(errors).length === 0, errors, data: { name, email, phone, company, budget, message } };
}
