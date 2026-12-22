import { BUDGETS } from "./validation";

export const STATUSES = ["new", "contacted", "qualified", "lost"];

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Shared by the admin list and the CSV export, so both use the same filter.
export function buildLeadQuery({ q = "", budget = "", status = "" } = {}) {
  const query = {};
  const term = String(q).trim().slice(0, 100);
  if (term) {
    const rx = new RegExp(escapeRegex(term), "i");
    query.$or = [{ name: rx }, { email: rx }, { phone: rx }];
  }
  if (BUDGETS.includes(budget)) query.budget = budget;
  if (STATUSES.includes(status)) query.status = status;
  return query;
}
