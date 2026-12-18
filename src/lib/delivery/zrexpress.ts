import { randomUUID } from "node:crypto";
import { getEnv } from "../../env.js";
import { OUTSIDE_TIMEOUT_MS } from "../timeout.js";
import { DeliveryError, type DeliveryProvider, type DeliveryRate, type ParcelInput } from "./types.js";

type FetchLike = typeof fetch;

interface Territory { id: string; code: number; name: string | null; level: string | null; parentId: string | null }
interface Hub { id: string; isPickupPoint?: boolean; address?: { cityTerritoryId?: string | null; districtTerritoryId?: string | null } | null }
interface Parcel { id?: string; trackingNumber?: string | null; state?: { name?: string | null } | null }

/** Lower-case, no accents, letters and digits only: "Bab-Ezzouar" and "BAB EZZOUAR" compare equal. */
export const placeKey = (s: string) =>
  s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

/** ZR Express wants an international number: 0550123456 → +213550123456. */
export function intlPhone(phone: string): string {
  let d = phone.replace(/\D/g, "");
  if (d.startsWith("00")) d = d.slice(2);
  if (d.startsWith("213")) return `+${d}`;
  if (d.startsWith("0")) d = d.slice(1);
  return `+213${d}`;
}

/**
 * ZR Express, new platform (https://docs.zrexpress.app). Headers X-Api-Key (portal → API Rest → Token API) + X-Tenant.
 * Places are ZR "territories" (wilaya → commune) looked up by wilaya code then commune name, cached per instance;
 * desk delivery goes to a ZR pickup point in the customer's wilaya (same commune first).
 * NOTE: written from ZR Express's public API documentation and covered by tests against a fake server;
 * check it once with real keys before launch (territory names, state names).
 */
export function zrExpress(opts: { fetch?: FetchLike; apiKey?: string; tenantId?: string; baseUrl?: string; timeoutMs?: number } = {}): DeliveryProvider {
  const http = opts.fetch ?? fetch;
  const cfg = () => {
    const env = getEnv();
    return { key: opts.apiKey ?? env.ZR_EXPRESS_API_KEY, tenant: opts.tenantId ?? env.ZR_EXPRESS_TENANT_ID, base: opts.baseUrl ?? "https://api.zrexpress.app/api/v1" };
  };

  async function call(path: string, init: { method?: string; body?: unknown } = {}): Promise<unknown> {
    const { key, tenant, base } = cfg();
    if (!key || !tenant) throw new DeliveryError("ZR Express keys are not set");
    let res: Response;
    let text: string;
    try {
      const signal = AbortSignal.timeout(opts.timeoutMs ?? OUTSIDE_TIMEOUT_MS);
      res = await http(`${base}${path}`, {
        method: init.method ?? "GET",
        headers: { "X-Api-Key": key, "X-Tenant": tenant, "Content-Type": "application/json", Accept: "application/json" },
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
        signal,
      });
      text = await res.text();
    } catch (e) {
      const name = (e as Error).name;
      if (name === "TimeoutError" || name === "AbortError") throw new DeliveryError("ZR Express did not answer in time", true, true);
      throw new DeliveryError("Could not reach ZR Express", true);
    }
    let data: unknown = null;
    try { data = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
    // Never put the response body in the error: it can echo the customer's personal data.
    if (!res.ok) throw new DeliveryError(`ZR Express answered ${res.status}`, res.status >= 500 || res.status === 429, false, res.status === 404);
    return data;
  }

  const search = async <T>(what: "territories" | "hubs", body: Record<string, unknown>): Promise<T[]> =>
    ((await call(`/${what}/search`, { method: "POST", body: { pageNumber: 1, pageSize: 1000, ...body } })) as { items?: T[] } | null)?.items ?? [];

  const wilayas = new Map<number, Territory>();
  const communes = new Map<string, Territory[]>();
  let hubs: Hub[] | null = null;

  async function wilayaOf(i: ParcelInput): Promise<Territory> {
    const code = i.wilayaCode;
    if (code && wilayas.has(code)) return wilayas.get(code)!;
    const all = await search<Territory>("territories", { advancedFilter: { field: "level", operator: "eq", value: "wilaya" } });
    for (const t of all) if (t.level === "wilaya" || !t.parentId) wilayas.set(t.code, t);
    const w = (code && wilayas.get(code)) || [...wilayas.values()].find((t) => placeKey(t.name ?? "") === placeKey(i.wilayaName));
    if (!w) throw new DeliveryError("ZR Express does not know this wilaya");
    return w;
  }

  async function communeOf(w: Territory, name: string): Promise<Territory> {
    let list = communes.get(w.id);
    if (!list) {
      list = await search<Territory>("territories", { advancedFilter: { field: "parentId", operator: "eq", value: w.id } });
      list = list.filter((t) => t.parentId === w.id);
      communes.set(w.id, list);
    }
    const k = placeKey(name);
    const flat = k.replace(/ /g, "");
    const c = list.find((t) => placeKey(t.name ?? "") === k) ?? list.find((t) => placeKey(t.name ?? "").replace(/ /g, "") === flat);
    if (!c) throw new DeliveryError("ZR Express does not know this commune");
    return c;
  }

  async function pickupPoint(w: Territory, c: Territory): Promise<string> {
    hubs ??= (await search<Hub>("hubs", {})).filter((h) => h.isPickupPoint);
    const inWilaya = hubs.filter((h) => h.address?.cityTerritoryId === w.id);
    const hub = inWilaya.find((h) => h.address?.districtTerritoryId === c.id) ?? inWilaya[0];
    if (!hub) throw new DeliveryError("No ZR Express desk in this wilaya");
    return hub.id;
  }

  const getParcel = async (idOrTracking: string) => (await call(`/parcels/${encodeURIComponent(idOrTracking)}`)) as Parcel | null;

  return {
    id: "zrexpress",
    name: "ZR Express",
    configured: () => !!(cfg().key && cfg().tenant),
    async createParcel(i: ParcelInput) {
      const w = await wilayaOf(i);
      const c = await communeOf(w, i.communeName);
      const desk = i.deliveryType === "desk";
      const items = i.items?.length ? i.items : [{ name: i.productList || "Articles", quantity: 1, unitPrice: i.amountToCollect }];
      const description = (i.productList || "Articles").slice(0, 250).padEnd(2, ".");
      const parcel: Record<string, unknown> = {
        // Not linked to a ZR customer record: the docs allow any new UUID here.
        customer: { customerId: randomUUID(), name: i.customerName.trim().slice(0, 100).padEnd(2, "."), phone: { number1: intlPhone(i.phone) } },
        deliveryAddress: { cityTerritoryId: w.id, districtTerritoryId: c.id, street: i.address.slice(0, 250) },
        orderedProducts: items.map((p) => ({ productName: p.name.slice(0, 200), unitPrice: p.unitPrice, quantity: p.quantity, stockType: "none" })),
        deliveryType: desk ? "pickup-point" : "home",
        description,
        amount: i.amountToCollect,
        // Our order number, so the owner finds the parcel in the ZR dashboard (unique per attempt).
        externalId: `${i.orderNumber}-${Date.now().toString(36)}`,
      };
      if (desk) parcel.hubId = await pickupPoint(w, c);
      const created = (await call("/parcels", { method: "POST", body: parcel })) as { id?: string } | null;
      if (!created?.id) // ZR's own text may repeat the customer's details: never carried into our errors or logs.
        throw new DeliveryError("ZR Express refused the parcel");
      const p = await getParcel(created.id).catch(() => null);
      if (!p?.trackingNumber) {
        // Without a tracking number we cannot follow the parcel: remove it so nothing ships unseen.
        await call(`/parcels/${encodeURIComponent(created.id)}`, { method: "DELETE" }).catch(() => undefined);
        throw new DeliveryError("ZR Express gave no tracking number", true);
      }
      return { trackingNumber: p.trackingNumber, status: p.state?.name || "created" };
    },
    async getTracking(tracking) {
      const p = await getParcel(tracking);
      return { status: p?.state?.name || "unknown" };
    },
    async getRates() {
      const r = (await call("/delivery-pricing/rates")) as { rates?: { toTerritoryCode?: number | null; toTerritoryLevel?: string | null; deliveryPrices?: { deliveryType?: string | null; price?: number }[] | null }[] } | null;
      const out = new Map<number, DeliveryRate>();
      for (const t of r?.rates ?? []) {
        const code = t.toTerritoryCode ?? 0;
        // Wilaya-level prices only (communes may carry their own rows): codes 1–58.
        if (!Number.isInteger(code) || code < 1 || code > 58 || (t.toTerritoryLevel && t.toTerritoryLevel !== "wilaya")) continue;
        const price = (type: string) => {
          const p = t.deliveryPrices?.find((d) => (d.deliveryType ?? "").toLowerCase() === type)?.price;
          return typeof p === "number" && p >= 0 ? Math.round(p) : null;
        };
        out.set(code, { wilayaCode: code, home: price("home"), desk: price("pickup-point") });
      }
      return [...out.values()].sort((a, b) => a.wilayaCode - b.wilayaCode);
    },
    async cancelParcel(tracking) {
      const p = await getParcel(tracking);
      if (!p?.id) throw new DeliveryError("ZR Express does not know this parcel");
      await call(`/parcels/${encodeURIComponent(p.id)}`, { method: "DELETE" });
    },
  };
}
