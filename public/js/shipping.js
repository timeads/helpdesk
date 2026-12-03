import { api } from "./api.js";
import { navigate, setShipReady } from "./app.js";
import { h, mount, icon, money, shortDate, relTime, fullTime, toast, busy, spinner, skeletonRows, modal } from "./ui.js";
import { invoiceCopies, labelFormat, openCommercialInvoice, openPackingSlips, printLabels, printSettings, reserveWindow, setInvoiceCopies } from "./printing.js";
import { renderScan } from "./scan.js";
import { deadline, shipByChip } from "./deadline.js";
import { parseCsv } from "./settings-support.js";

const VIEWS = [
  ["ready", "Ready to ship"],
  ["pickup", "In-store pickup"],
  ["priority", "Priority"],
  ["signature", "Needs signature"],
  ["payment_pending", "Payment pending"],
  ["on_hold", "On hold"],
  ["international", "International"],
  ["all", "All open"],
];
const VIEW_FILTERS = {
  ready: (o) => !o.hold && !o.paymentPending && !o.hasLabel && !o.pickup,
  priority: (o) => !o.hold && !o.paymentPending && !o.hasLabel && !o.pickup && o.priority,
  pickup: (o) => o.pickup && !o.pickedUpAt,
  payment_pending: (o) => o.paymentPending && !o.hasLabel,
  on_hold: (o) => !!o.hold && !o.hasLabel,
  international: (o) => o.international && !o.hasLabel && !o.pickup,
  signature: (o) => !o.hold && !o.paymentPending && !o.hasLabel && !o.pickup && !!o.plan.signature,
  all: () => true,
};
const POLICIES = [
  ["rule", "Rules, else cheapest"],
  ["cheapest", "Cheapest"],
  ["fastest", "Fastest"],
  ["usps:GroundAdvantage", "USPS Ground Advantage"],
  ["usps:Priority", "USPS Priority Mail"],
  ["03", "UPS Ground"],
  ["12", "UPS 3 Day Select"],
  ["02", "UPS 2nd Day Air"],
  ["13", "UPS Next Day Air Saver"],
  ["01", "UPS Next Day Air"],
];
const EMPTY_TO = { name: "", company: "", phone: "", address1: "", address2: "", city: "", state: "", zip: "", country: "US", residential: true };

const lbOz = (lb) => {
  if (!(lb > 0)) return "—";
  const oz = Math.round(lb * 16);
  return oz >= 16 ? `${Math.floor(oz / 16)} lb${oz % 16 ? ` ${oz % 16} oz` : ""}` : `${oz} oz`;
};
const ago = (iso) => {
  const r = relTime(iso);
  return r === "now" ? "just now" : /\d[mhd]$/.test(r) ? `${r} ago` : r;
};
// Signature orders vs Redo: Redo can't add a signature through the app yet, so its price comes without one.
// Redo's site charges this much to add a signature (checked Oct 2026: $19.28 → $25.53), so it's added before comparing.
// When Redo with a signature is still at least REDO_SAVE_MIN cheaper, buy that label on Redo's site.
const REDO_SIGNATURE_FEE = 6.25;
const REDO_SAVE_MIN = 3;
const REDO_SITE = "https://app.getredo.com";
/** What Redo would charge with a signature added on its site. */
const redoWithSig = (redo) => Math.round((redo.total + REDO_SIGNATURE_FEE) * 100) / 100;
const redoSaving = (best, redo) => (best && redo ? Math.round((best.total - redoWithSig(redo)) * 100) / 100 : null);

/** A small carrier mark (UPS brown, USPS blue, FedEx purple…) so options are easy to tell apart at a glance. */
const CARRIER_MARKS = {
  ups: ["UPS", "ups"], usps: ["USPS", "usps"], fedex: ["FedEx", "fedex"], dhl: ["DHL", "dhl"], "dhl express": ["DHL", "dhl"], "dhl ecommerce": ["DHL", "dhl"],
  ontrac: ["OnTrac", "ontrac"], "amazon shipping": ["amzn", "amazon"], "canada post": ["CP", "canpost"],
};
/** Where a label is bought: our own UPS account, EasyPost or Redo. */
const VIA = {
  TTW: { label: "TTW", title: "Bought on Tuft the World's own UPS account" },
  EasyPost: { label: "EasyPost", title: "Bought through EasyPost (paid from the EasyPost wallet)" },
  Redo: { label: "Redo", title: "Bought through Redo (paid from the Redo labels balance)" },
};
const viaChip = (source) => h("span", { class: "badge plain via-chip", title: VIA[source]?.title ?? "", style: { marginLeft: "8px", fontWeight: 600, verticalAlign: "middle" } }, `via ${VIA[source]?.label ?? source}`);

function carrierMark(r, small = false) {
  const name = String(r.carrier || (/^\d/.test(r.serviceCode) ? "UPS" : r.serviceName.split(" ")[0])).toLowerCase();
  const [label, cls] = CARRIER_MARKS[name] ?? [String(r.carrier || "?").slice(0, 5), "other"];
  return h("span", { class: `carrier-mark ${cls}${small ? " sm" : ""}`, title: r.carrier || "", "aria-hidden": "true" },
    cls === "fedex" ? [h("b", {}, "Fed"), h("i", {}, "Ex")] : label);
}

/** The order page covers the screen; the side menu can stay visible next to it (remembered on this computer). */
const orderNavOn = () => { try { return localStorage.getItem("op-nav") === "1"; } catch { return false; } };
function toggleOrderNav() {
  const on = !document.body.classList.contains("order-nav");
  document.body.classList.toggle("order-nav", on);
  try { localStorage.setItem("op-nav", on ? "1" : "0"); } catch { /* private mode */ }
}

let shipStatus = null; // /shipping/status, for notices inside the queue

/** Why an order needs (or doesn't need) a signature: the rule that asked, or a choice saved on the order. */
function signatureReason(plan) {
  const rule = plan?.rules?.signatureRule;
  if (plan?.signatureFrom === "saved") return "Chosen on this order";
  if (plan?.signatureFrom === "saved-none") return rule ? `Turned off on this order (rule “${rule}” asks for one)` : null;
  if (plan?.signature && rule) return `Rule: ${rule}`;
  return null;
}
const sigWhy = (plan) => {
  const why = signatureReason(plan);
  return why ? h("span", { class: "small muted", style: { fontWeight: 400 } }, why) : null;
};

const newBatchId = () => `B${new Date().toISOString().slice(2, 10).replace(/-/g, "")}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;

export function renderShipping(main) {
  const path = location.pathname;
  const params = new URLSearchParams(location.search);
  const tab = path.startsWith("/shipping/scan") ? "scan" : path.startsWith("/shipping/rates") ? "rates" : path.startsWith("/shipping/all") ? "all" : path.startsWith("/shipping/batches") || params.get("tab") === "history" ? "batches" : "queue";

  const body = h("div");
  const notices = h("div");
  const blank = h("button", { class: "btn sm", onclick: () => openOrderPage(null) }, icon("plus"), "Blank label");
  const printerChip = h("a", { class: "badge plain", href: "/settings/printing", "data-link": "", title: "Printer for this computer — change in Settings", style: { textDecoration: "none" } },
    icon("printer"), printSettings().labels === "zebra" ? "Zebra printer" : "Browser printing");
  const tabLink = (id, href, label) => h("a", { class: "tab" + (tab === id ? " active" : ""), href, "data-link": "" }, label);
  mount(main, h("div", { class: "page" },
    h("header", { class: "page-head ship-head" }, h("div", { class: "inner" },
      h("div", { class: "row", style: { justifyContent: "space-between" } },
        h("div", {}, h("h1", {}, "Shipping"), h("p", { class: "sub" }, "Orders waiting to ship, labels from every carrier, packing slips and the packing station.")),
        h("div", { class: "row" }, printerChip, blank)),
      h("nav", { class: "tabs-line", "aria-label": "Shipping" },
        tabLink("queue", "/shipping", "To ship"), tabLink("all", "/shipping/all", "All orders"), tabLink("scan", "/shipping/scan", "Scan & pack"), tabLink("batches", "/shipping/batches", "Label batches"), tabLink("rates", "/shipping/rates", "Rate calculator")))),
    h("div", { class: "page-inner wide" }, notices, body)));

  api("/shipping/status").then((st) => {
    shipStatus = st;
    const n = [];
    // Redo labels balance below the alert amount (auto-reload can lag behind a busy day)
    if (st.redoBalance?.low) n.push(h("div", { class: "notice bad" }, h("b", {}, `Redo balance is low: ${money(st.redoBalance.balance, "USD")}`),
      ` (alert below ${money(st.redoBalance.threshold, "USD")}). Auto-reload can take a while — top up on `, h("a", { href: REDO_SITE, target: "_blank", rel: "noopener" }, "Redo's site"),
      " before buying several Redo labels, or use your UPS account meanwhile."));
    // Redo signature labels stopped working (Redo changed its API): say why, with a way to look again
    if (st.redo && !st.redoSignatureReady && st.redoSignatureReason) {
      const again = h("button", { class: "btn sm" }, icon("refresh"), "Look again");
      again.onclick = busy(again, async () => {
        const r = await api("/shipping/redo-signature/recheck", { method: "POST" });
        toast(r.ready ? "Redo signature labels work again" : `Still not working: ${r.reason ?? "unknown"}`, !r.ready);
        if (r.ready) location.reload();
      });
      n.push(h("div", { class: "notice bad" }, h("b", {}, "Redo labels can't require a signature right now. "), st.redoSignatureReason,
        h("div", { class: "row", style: { marginTop: "6px", gap: "8px" } }, again, h("span", { class: "small muted" }, "Signature orders use your UPS account and EasyPost meanwhile."))));
    }
    if (st.demo) n.push(h("div", { class: "notice info" }, "Demo data — Shopify isn't connected, so these are sample orders."));
    if (!st.ups && !st.usps && !st.redo) n.push(h("div", { class: "notice info" }, "No carrier connected yet. Add your UPS or EasyPost keys in Settings → Connections to get rates and buy labels."));
    else if (st.ups && st.upsEnv !== "production") n.push(h("div", { class: "notice info" }, "UPS test mode: labels aren't billed. Switch Mode to production in Settings → Connections when ready."));
    mount(notices, n.length ? h("div", { class: "stack", style: { marginBottom: "16px" } }, n) : null);
  }).catch(() => {});

  const cleanups = [];
  if (tab === "scan") cleanups.push(renderScan(body, { openSlideout: (o, extra = {}) => openOrderPage(o, { list: [], ...extra }) }));
  else if (tab === "batches") renderBatches(body);
  else if (tab === "rates") renderRateCalc(body);
  else if (tab === "all") renderHistory(body, params);
  else cleanups.push(renderQueue(body, params));

  // A ticket's "Ship" button links here with ?order=
  const preselect = params.get("order");
  if (preselect) api(`/shipping/orders/${encodeURIComponent(preselect)}`).then(({ order }) => openOrderPage(order, { ticketId: params.get("ticket"), list: queueApi?.list() })).catch((e) => toast(e.message, true));

  return () => {
    cleanups.forEach((f) => f && f());
    closeOrderPage(true);
  };
}

// ---------------------------------------------------------------- Queue

let queueApi = null; // lets the order page refresh the queue after buying a label and step through it

/** The carrier's tracking page; without a carrier, UPS numbers start with 1Z and the rest are taken as USPS. */
const TRACK_URLS = {
  UPS: "https://www.ups.com/track?tracknum=",
  USPS: "https://tools.usps.com/go/TrackConfirmAction?tLabels=",
  FedEx: "https://www.fedex.com/fedextrack/?trknbr=",
  OnTrac: "https://www.ontrac.com/tracking/?number=",
  "DHL eCommerce": "https://webtrack.dhlecs.com/?trackingnumber=",
  "DHL Express": "https://www.dhl.com/us-en/home/tracking/tracking-express.html?tracking-id=",
  "Amazon Shipping": "https://track.amazon.com/tracking/",
};
const trackHref = (n, carrier) => {
  const base = TRACK_URLS[carrier] ?? (carrier && carrier !== "UPS" && carrier !== "USPS" ? "https://parcelsapp.com/en/tracking/" : /^1Z/i.test(n) ? TRACK_URLS.UPS : TRACK_URLS.USPS);
  return base + encodeURIComponent(n);
};

const SOURCE_LABEL = { rule: "by rule", learned: "remembered", "learned-similar": "remembered (similar order)", saved: "your choice" };

/** The latest choices saved per order in this session (the queue's copy of an order can be older). */
const drafts = new Map();

// ---- Live carrier quotes for queue rows (cached per order + package, a few at a time)
const quoteCache = new Map();
const quoteKey = (o) => `${o.id}|${JSON.stringify(o.plan.parcels ?? [o.plan.parcel])}|${o.plan.signature ?? ""}`;
function pickRate(rates, policy, plan) {
  if (!rates?.length) return null;
  const want = policy === "rule" ? plan.service ?? "cheapest" : policy;
  if (want === "fastest") return [...rates].filter((r) => r.days).sort((a, b) => a.days - b.days || a.total - b.total)[0] ?? rates[0];
  if (want === "cheapest") return [...rates].sort((a, b) => a.total - b.total)[0];
  return rates.find((r) => r.serviceCode === want || r.alt?.includes(want)) ?? null;
}
function loadQuotes(orders, onEach) {
  const todo = orders.filter((o) => o.plan.weightKnown && !o.hasLabel && !o.pickup && !quoteCache.has(quoteKey(o)));
  let i = 0;
  const worker = async () => {
    while (i < todo.length) {
      const o = todo[i++];
      const key = quoteKey(o);
      quoteCache.set(key, { loading: true });
      try {
        const { rates, redo } = await api("/shipping/rates", { method: "POST", body: { to: addressFromOrder(o), parcels: o.plan.parcels ?? [o.plan.parcel], signature: o.plan.signature || undefined, customs: o.international ? await customsFor(o) : undefined } });
        quoteCache.set(key, { rates, redo });
      } catch (e) {
        quoteCache.set(key, { error: e.message });
      }
      onEach(o);
    }
  };
  return Promise.all([worker(), worker(), worker()]);
}

/** Customs list for an order: Shopify HS/origin, then remembered per-product details, then defaults. */
async function customsFor(o) {
  const key = (l) => (l.sku || `${l.title}${l.variantTitle ? " / " + l.variantTitle : ""}`).toLowerCase();
  const W = { POUNDS: 1, OUNCES: 1 / 16, KILOGRAMS: 2.20462, GRAMS: 0.00220462 };
  const { settings, profiles } = await api("/shipping/customs", { method: "POST", body: { keys: o.lineItems.nodes.map(key) } });
  return {
    contents: settings.contents, dutiesPaidBy: settings.dutiesPaidBy, nonDelivery: settings.nonDelivery, signer: settings.signer,
    items: o.lineItems.nodes.map((l) => {
      const p = profiles[key(l)];
      const inv = l.variant?.inventoryItem;
      const w = inv?.measurement?.weight;
      return {
        productKey: key(l), lineId: l.id,
        description: (p?.description || l.title || settings.description).slice(0, 35),
        hsCode: (inv?.harmonizedSystemCode || p?.hs_code || settings.hsCode || "").replace(/\D/g, ""),
        origin: (inv?.countryCodeOfOrigin || p?.origin || settings.origin || "US").toUpperCase(),
        qty: l.quantity,
        unitValue: Number(l.discountedUnitPriceAfterAllDiscountsSet?.shopMoney.amount ?? 0),
        unitWeightLb: w && w.value > 0 ? w.value * (W[w.unit] ?? 1) : 0,
      };
    }),
  };
}

const addrCache = new Map();
/**
 * One box (or several), one shipment for orders to the same person and address: opens the order page with every
 * item of the group, so boxes and items can be adjusted like any order. Each order is marked shipped with the tracking.
 */
async function shipTogether(orderIds, onDone) {
  const open = () => api(`/shipping/merge/order?ids=${orderIds.map(encodeURIComponent).join(",")}`);
  try {
    let r;
    try {
      r = await open();
    } catch (e) {
      // Addresses that don't read exactly the same: show both and let the teammate decide
      if (!String(e.message).startsWith("ADDRESS_MISMATCH")) throw e;
      const detail = e.message.replace(/^ADDRESS_MISMATCH\s*/, "");
      if (!confirm(`${detail}\n\nAre these the same place? Ship them together anyway — the label goes to the first (oldest) order's address.`)) return;
      await api("/shipping/merge/approve", { method: "POST", body: { ids: orderIds } });
      r = await open();
    }
    onDone?.();
    openOrderPage(r.order, { list: [] });
  } catch (e) {
    toast(e.message, true);
  }
}

function loadAddressChecks(orders, onEach) {
  const todo = orders.filter((o) => !o.hasLabel && !o.international && !o.pickup && !addrCache.has(o.id));
  let i = 0;
  const worker = async () => {
    while (i < todo.length) {
      const o = todo[i++];
      addrCache.set(o.id, { loading: true });
      try {
        addrCache.set(o.id, await api("/shipping/verify-address", { method: "POST", body: { address: addressFromOrder(o) } }));
      } catch {
        addrCache.delete(o.id);
      }
      onEach(o);
    }
  };
  return Promise.all([worker(), worker()]);
}

function savedSort() {
  try { const v = localStorage.getItem("shipSort"); return ["box", "contents"].includes(v) ? v : "newest"; } catch { return "newest"; }
}

/** The box an order is planned to go in, as shown in the Box column. */
export function boxNameOf(o) {
  const n = o.plan?.boxes?.length ?? 1;
  return n > 1 ? `${n} boxes` : o.plan?.preset?.name ?? "Custom";
}

/** What's in the order: "AK-I Cut Pile × 1 + Yarn · Red × 2", same text for identical orders. */
export function contentsLabel(o) {
  if (o.manual) return "Saved label";
  const qty = (l) => l.unfulfilledQuantity ?? l.quantity;
  const parts = (o.lineItems?.nodes ?? []).filter((l) => qty(l) > 0)
    .map((l) => `${l.title}${l.variantTitle ? ` · ${l.variantTitle}` : ""} × ${qty(l)}`).sort();
  return parts.join(" + ") || "No items";
}

/** Rows that share this key sit together under one heading; null = no grouping. */
export function groupKeyOf(o, by) {
  if (by === "box") return boxNameOf(o);
  if (by === "contents") return contentsLabel(o);
  return null;
}

/** Box size: one-box orders by box (smallest volume first), then multi-box, then custom; contents next, oldest first.
 *  Contents: biggest groups of identical orders first, so a run of kits prints together. */
export function sortQueue(rows, by) {
  if (by !== "box" && by !== "contents") return rows;
  const vol = (o) => {
    const p = o.plan?.preset;
    if ((o.plan?.boxes?.length ?? 1) > 1) return 1e9;
    return p ? (p.length || 0) * (p.width || 0) * (p.height || 0) || 1e8 : 2e9;
  };
  const size = new Map();
  for (const o of rows) { const k = groupKeyOf(o, by); size.set(k, (size.get(k) ?? 0) + 1); }
  const age = (o) => Date.parse(o.createdAt) || 0;
  return rows.map((o, i) => ({ o, i })).sort((a, b) => {
    const ka = groupKeyOf(a.o, by), kb = groupKeyOf(b.o, by);
    if (ka !== kb) {
      if (by === "box") return vol(a.o) - vol(b.o) || ka.localeCompare(kb);
      return size.get(kb) - size.get(ka) || ka.localeCompare(kb);
    }
    if (by === "box") { const c = contentsLabel(a.o).localeCompare(contentsLabel(b.o)); if (c) return c; }
    return age(a.o) - age(b.o) || a.i - b.i;
  }).map((x) => x.o);
}

function renderQueue(root, params) {
  const st = { view: params.get("view") || "ready", orders: [], counts: {}, selected: new Set(), q: "", searchResults: null, policy: "rule", sortBy: savedSort() };
  const sortSel = h("select", { class: "input sm queue-sort", "aria-label": "Sort orders", title: "Group orders that pack the same way, then select a group to print its packing slips together" },
    [["newest", "Sort: Oldest first"], ["box", "Sort: Box size"], ["contents", "Sort: Contents"]].map(([v, l]) => h("option", { value: v, selected: st.sortBy === v }, l)));
  sortSel.onchange = () => { st.sortBy = sortSel.value; try { localStorage.setItem("shipSort", st.sortBy); } catch {} draw(); };
  const chips = h("div", { class: "view-chips", role: "tablist" });
  const search = h("input", { class: "input", type: "search", placeholder: "Find any order — #, email or name", "aria-label": "Search orders" });
  const bulk = h("div", { class: "bulk-bar card", hidden: true });
  const progress = h("div");
  const mergeEl = h("div", { class: "merge-sugs" });
  const sigEl = h("div");
  const tableWrap = h("div", { class: "card table-card" }, skeletonRows(5));
  const updated = h("span", { class: "small muted", style: { whiteSpace: "nowrap" } });
  const refresh = h("button", { class: "btn sm", title: "Get the latest orders from Shopify (also happens every few minutes)" }, icon("refresh"), "Refresh");
  refresh.onclick = busy(refresh, async () => { await load(); toast("Up to date with Shopify"); });
  mount(root, h("div", { class: "row", style: { marginBottom: "12px", alignItems: "flex-start" } }, chips,
    h("div", { class: "row queue-tools", style: { marginLeft: "auto", gap: "8px", flexWrap: "nowrap" } }, updated, refresh, sortSel, h("div", { class: "search", style: { minWidth: "240px" } }, icon("search"), search))),
    bulk, progress, sigEl, mergeEl, tableWrap);

  const load = async () => {
    try {
      const r = await api("/shipping/queue");
      st.orders = r.orders;
      st.counts = r.counts;
      setShipReady(r.counts.ready ?? 0);
      st.merges = r.merges ?? [];
      st.savedMerges = r.savedMerges ?? [];
      st.loadedAt = Date.now();
      draw();
      tick();
    } catch (e) {
      mount(tableWrap, h("div", { class: "empty" }, h("h2", {}, "Couldn't load orders"), h("p", {}, e.message)));
    }
  };
  queueApi = { reload: load, list: () => visible(), find: (id) => st.orders.find((x) => x.id === id) };

  let t;
  search.addEventListener("input", () => {
    clearTimeout(t);
    t = setTimeout(async () => {
      st.q = search.value.trim();
      if (!st.q) { st.searchResults = null; draw(); return; }
      try { st.searchResults = (await api(`/shipping/orders?q=${encodeURIComponent(st.q)}`)).orders; draw(); }
      catch (e) { toast(e.message, true); }
    }, 300);
  });

  const savingOf = (o) => {
    const q = quoteCache.get(quoteKey(o));
    return q?.rates ? redoSaving(pickRate(q.rates, st.policy, o.plan), q.redo) ?? -Infinity : -Infinity;
  };
  const visible = () => {
    const rows = st.searchResults ?? st.orders.filter(VIEW_FILTERS[st.view]);
    if (st.view === "signature" && st.redoSort && !st.searchResults) return [...rows].sort((a, b) => savingOf(b) - savingOf(a));
    return sortQueue(rows, st.sortBy);
  };

  function draw() {
    mount(chips, VIEWS.map(([id, label]) => h("button", {
      class: "view-chip" + (st.view === id && !st.searchResults ? " active" : ""), role: "tab", "aria-selected": st.view === id,
      onclick: () => { st.view = id; st.selected.clear(); search.value = ""; st.searchResults = null; history.replaceState(null, "", `/shipping?view=${id}`); draw(); },
    }, label, h("span", { class: "n" }, st.counts[id] ?? 0))));
    const rows = visible();
    for (const id of [...st.selected]) if (!rows.some((o) => o.id === id)) st.selected.delete(id);
    drawBulk(rows);
    drawMerges();
    drawSigBar();
    if (!rows.length) {
      mount(tableWrap, h("div", { class: "empty" }, h("h2", {}, st.searchResults ? "No matching orders" : st.view === "ready" ? "Nothing waiting to ship" : "Nothing here"),
        h("p", {}, st.searchResults ? "Try the order number (e.g. 68762), the customer's email or their name." : "Orders appear here as they come in from Shopify.")));
      return;
    }
    const all = rows.every((o) => st.selected.has(o.id));
    const allBox = h("input", { type: "checkbox", checked: all && rows.length > 0, "aria-label": "Select all" });
    allBox.indeterminate = !all && st.selected.size > 0;
    allBox.onchange = () => { rows.forEach((o) => (allBox.checked ? st.selected.add(o.id) : st.selected.delete(o.id))); draw(); };
    mount(tableWrap, h("div", { class: "tbl-wrap" }, h("table", { class: "tbl queue" },
      h("thead", {}, h("tr", {}, h("th", { class: "chk" }, allBox),
        ["Order", "Customer", "Items", "Weight", "Box", "Customer chose", "Paid", "Best quote · margin", "Ship to", ""].map((x) => h("th", { class: x === "Paid" ? "num" : null }, x)))),
      h("tbody", {}, rows.flatMap((o, i) => {
        const gkey = groupKeyOf(o, st.sortBy);
        const head = gkey != null && (i === 0 || groupKeyOf(rows[i - 1], st.sortBy) !== gkey) ? groupHead(rows.filter((x) => groupKeyOf(x, st.sortBy) === gkey), st.sortBy) : null;
        return head ? [head, orderRow(o)] : [orderRow(o)];
      })))));
    function groupHead(members, by) {
      const allIn = members.every((o) => st.selected.has(o.id));
      const cb = h("input", { type: "checkbox", checked: allIn, "aria-label": "Select this group" });
      cb.indeterminate = !allIn && members.some((o) => st.selected.has(o.id));
      cb.onchange = () => { members.forEach((o) => (cb.checked ? st.selected.add(o.id) : st.selected.delete(o.id))); draw(); };
      const label = by === "box" ? boxNameOf(members[0]) : contentsLabel(members[0]);
      return h("tr", { class: "grp-row" }, h("td", { class: "chk" }, cb),
        h("td", { colspan: 10 }, h("b", {}, label), h("span", { class: "muted" }, ` · ${members.length} order${members.length === 1 ? "" : "s"}`),
          by === "contents" ? h("span", { class: "muted small" }, ` · ${boxNameOf(members[0])}`) : null));
    }
    function orderRow(o) {
        const box = h("input", { type: "checkbox", checked: st.selected.has(o.id), "aria-label": `Select ${o.name}` });
        box.onclick = (e) => e.stopPropagation();
        box.onchange = () => { box.checked ? st.selected.add(o.id) : st.selected.delete(o.id); drawBulk(rows); tr.classList.toggle("sel", box.checked); };
        const a = o.shippingAddress || {};
        const tr = h("tr", { "data-order": o.id, class: "click" + (st.selected.has(o.id) ? " sel" : ""), tabindex: 0, onclick: () => openOrderPage(o), onkeydown: (e) => { if (e.key === "Enter") openOrderPage(o); } },
          h("td", { class: "chk" }, box),
          h("td", { class: "nowrap" }, h("b", {}, o.name), h("div", { class: "small muted", title: fullTime(o.createdAt) }, ago(o.createdAt))),
          h("td", {}, a.name || o.email || "—"),
          h("td", {}, o.manual ? h("span", { class: "badge plain", title: o.manualNote || "Saved from the blank-label page" }, "Saved label") : o.itemCount),
          h("td", { class: "nowrap" + (o.plan.weightKnown ? "" : " muted") }, o.plan.weightKnown ? lbOz(o.plan.totalWeight ?? o.plan.parcel.weight) : "Needs weight"),
          h("td", {}, h("div", { class: "cell-box", title: (o.plan.boxes ?? []).map((b) => b.preset?.name ?? "Custom").join(" + ") },
              (o.plan.boxes?.length ?? 1) > 1 ? `${o.plan.boxes.length} boxes` : o.plan.preset?.name ?? "Custom"),
            o.plan.source !== "default" ? h("div", { class: "small muted" }, SOURCE_LABEL[o.plan.source] ?? "") : null),
          h("td", {}, o.marketplace ? h("span", { class: "badge plain", style: { marginRight: "6px" } }, o.marketplace) : null, o.requestedService || "—",
            o.priority && !o.shipBy ? h("span", { class: "badge warn plain", style: { marginLeft: "6px" } }, "Priority") : null,
            o.shipBy ? h("div", { style: { marginTop: "3px" } }, shipByChip(o)) : null),
          h("td", { class: "num" }, o.manual ? h("span", { class: "muted", title: "Saved label — no sale" }, "—") : money(o.shippingPaid, "USD")),
          quoteCell(o),
          h("td", {}, h("div", {}, [a.city, a.provinceCode].filter(Boolean).join(", "), o.international ? h("span", { class: "badge plain", style: { marginLeft: "6px" } }, a.countryCodeV2) : null), addrCell(o)),
          h("td", { class: "flags" },
            o.hold ? h("span", { class: "badge bad", title: o.hold }, o.holdUntil ? `Hold · until ${holdDate(o.holdUntil)}` : "On hold") : null,
            !o.hold && o.holdEnded && !o.hasLabel ? h("span", { class: "badge good plain", title: `Was on hold until ${holdDate(o.holdEnded)}` }, "Back from hold") : null,
            o.paymentPending ? h("span", { class: "badge warn" }, "Payment pending") : null,
            o.manual ? h("span", { class: "badge plain", title: o.manualNote || "Saved from the blank-label page" }, "Saved label") : null,
            (() => {
              const g = (st.savedMerges ?? []).find((m) => m.orderIds.includes(o.id));
              return g ? h("span", { class: "badge plain", title: `Saved to ship together: ${g.names.join(" + ")}` }, "Shipping together") : null;
            })(),
            o.hasLabel ? h("span", { class: "badge good" }, "Label bought") : null,
            o.pickup ? (o.pickupReadyAt ? h("span", { class: "badge good", title: `Marked ready ${fullTime(o.pickupReadyAt)}` }, "Ready for pickup") : h("span", { class: "badge warn plain" }, "Pickup")) : null,
            o.slipPrinted ? h("span", { class: "badge plain", title: o.slipPrintedAt ? `Packing slip printed ${fullTime(o.slipPrintedAt)}` : "Packing slip printed" }, "Slip printed") : null,
            o.plan.signature ? h("span", { class: "badge plain", title: signatureReason(o.plan) ?? "" }, o.plan.signature === "adult" ? "Adult sig." : "Signature") : null,
            st.view === "signature" && signatureReason(o.plan) ? h("div", { class: "small muted sig-why" }, signatureReason(o.plan)) : null));
        return tr;
    }
    refreshQuotes(rows).then(() => {
      // Sorted by Redo savings: put the rows in order once every quote is in
      if (st.view !== "signature" || !st.redoSort) return;
      const now = visible().map((o) => o.id).join();
      if (now !== rows.map((o) => o.id).join()) draw();
    });
    refreshAddresses(rows);
  }

  const cells = new Map();
  function quoteCell(o) {
    const td = h("td", { class: "quote" });
    cells.set(o.id, td);
    fillQuote(o, td);
    return td;
  }
  function fillQuote(o, td = cells.get(o.id)) {
    if (!td) return;
    if (o.hasLabel) return mount(td, h("span", { class: "muted small" }, "—"));
    if (o.pickup) return mount(td, h("span", { class: "small muted" }, "No label — in-store pickup"));
    if (!o.plan.weightKnown) return mount(td, h("span", { class: "muted small" }, "Needs weight"));
    const q = quoteCache.get(quoteKey(o));
    if (!q || q.loading) return mount(td, h("span", { class: "skel-inline" }));
    if (q.error) return mount(td, h("span", { class: "small neg", title: q.error }, "No quote"));
    const r = pickRate(q.rates, st.policy, o.plan);
    if (!r) return mount(td, h("span", { class: "small muted" }, "Service not offered"));
    const m = o.shippingPaid - r.total;
    td.title = q.rates.map((x) => `${x.serviceName.replace(/ · Redo$/, "")}${x.source ? ` (${VIA[x.source]?.label ?? x.source})` : ""}: ${money(x.total, "USD")} → ${marginText(o.shippingPaid - x.total)}`).join("\n");
    const save = o.plan.signature ? redoSaving(r, q.redo) : null;
    mount(td, h("div", { class: "q-line" }, h("span", { class: "small q-service" }, carrierMark(r, true), r.serviceName.replace(/ · Redo$/, "").replace(/^USPS Priority Mail Express$/, "USPS Express").replace(/^USPS Priority Mail$/, "USPS Priority"),
      r.source ? h("span", { class: "muted", title: VIA[r.source]?.title ?? "" }, ` · ${VIA[r.source]?.label ?? r.source}`) : null), h("b", {}, money(r.total, "USD"))),
      o.manual ? null : h("div", { class: "margin " + (m >= 0 ? "pos" : "neg") }, `${marginText(m)} margin`),
      q.redo && o.plan.signature ? h("div", { class: "redo-line small", title: `${q.redo.serviceName.replace(/ · Redo$/, "")} on Redo: ${money(q.redo.total, "USD")} + about ${money(REDO_SIGNATURE_FEE, "USD")} to add the signature on Redo's site` },
        `Redo ~${money(redoWithSig(q.redo), "USD")}`,
        save >= REDO_SAVE_MIN ? h("span", { class: "badge warn", style: { marginLeft: "6px" } }, `save ${money(save, "USD")}`) : h("span", { class: "muted" }, save > 0 ? ` (−${money(save, "USD")})` : " (not cheaper)")) : null);
  }
  const refreshQuotes = (rows) => loadQuotes(rows, (o) => { fillQuote(o); if (st.selected.has(o.id)) drawBulk(visible()); });

  // Address check badge under the city (each address is checked once and cached)
  const addrCells = new Map();
  function addrCell(o) {
    const el = h("div", { class: "addr-badge" });
    addrCells.set(o.id, el);
    fillAddr(o, el);
    return el;
  }
  function fillAddr(o, el = addrCells.get(o.id)) {
    if (!el) return;
    const r = addrCache.get(o.id);
    if (!r || r.loading || r.status === "unchecked" || o.hasLabel) return mount(el);
    const map = { valid: ["good", "check", "Verified"], corrected: ["warn", "spam", "Suggested fix"], ambiguous: ["warn", "spam", "Check address"], invalid: ["bad", "spam", "Address not found"] };
    const [tone, ic, text] = map[r.status] ?? [];
    if (!tone) return mount(el);
    el.title = r.message;
    mount(el, h("span", { class: `addr-pill ${tone}` }, icon(ic), text));
  }
  const refreshAddresses = (rows) => loadAddressChecks(rows, (o) => fillAddr(o));

  // ---- Needs signature: what Redo would charge without one, to decide where to buy the label
  function drawSigBar() {
    if (st.view !== "signature" || st.searchResults) return mount(sigEl);
    const sort = h("button", { class: "btn sm" + (st.redoSort ? " primary" : "") }, icon("down"), st.redoSort ? "Sorted by Redo savings" : "Sort by Redo savings");
    sort.onclick = () => { st.redoSort = !st.redoSort; draw(); };
    mount(sigEl, h("div", { class: "card sig-bar" },
      h("div", { style: { minWidth: 0, flex: "1 1 320px" } },
        h("b", {}, "Orders that need a signature"),
        h("div", { class: "small muted" }, shipStatus && !shipStatus.redo
          ? "Connect Redo in Settings → Connections to compare its prices here."
          : shipStatus?.redoSignatureReady
            ? "Redo labels now include the signature: Redo rates show with the others on each order (marked “via Redo”), so you can buy them right here."
            : `Redo can't add a signature through the app yet. Under each quote is Redo's price with one added on its site (its price + about ${money(REDO_SIGNATURE_FEE, "USD")} for the signature). When that's ${money(REDO_SAVE_MIN, "USD")}+ cheaper (“save”), buy the label on Redo's site and add the signature there.`),
        null),
      h("div", { class: "row", style: { gap: "6px" } }, shipStatus?.redoSignatureReady ? null : sort, h("a", { class: "btn sm", href: REDO_SITE, target: "_blank", rel: "noopener" }, "Open Redo", icon("ext")))));
  }

  // ---- Ship together: orders to the same person and address (suggested, or picked by hand)
  function drawMerges() {
    const show = !st.searchResults && ["ready", "priority", "international", "all"].includes(st.view) && (st.merges?.length || st.savedMerges?.length);
    if (!show) return mount(mergeEl);
    // Groups saved to ship together (boxes picked on some computer): open one to buy the label
    const saved = (st.savedMerges ?? []).map((m) => {
      const go = h("button", { class: "btn primary sm" }, icon("printer"), "Open to buy label");
      go.onclick = busy(go, () => shipTogether(m.orderIds));
      const apart = h("button", { class: "btn ghost sm", title: "Stop shipping these together; each goes back to its own row" }, "Separate");
      apart.onclick = busy(apart, async () => {
        await api("/shipping/merge/unsave", { method: "POST", body: { ids: m.orderIds } });
        st.savedMerges = st.savedMerges.filter((x) => x !== m);
        drawMerges();
        draw();
      });
      return h("div", { class: "card merge-sug saved" },
        h("span", { class: "merge-ico" }, icon("check")),
        h("div", { class: "merge-text" },
          h("b", {}, `Saved to ship together: ${m.names.length} orders for ${m.customer}`),
          h("div", { class: "small muted" }, `${m.names.join(" + ")} · ${m.items} item${m.items === 1 ? "" : "s"} · ${m.address} · saved ${ago(m.savedAt)}`)),
        h("div", { class: "row", style: { gap: "6px", marginLeft: "auto" } }, apart, go));
    });
    mount(mergeEl, saved, (st.merges ?? []).map((m) => {
      const go = h("button", { class: "btn primary sm" }, icon("box"), "Ship together");
      go.onclick = busy(go, () => shipTogether(m.orderIds));
      const no = h("button", { class: "btn ghost sm" }, "Not now");
      no.onclick = busy(no, async () => { await api("/shipping/merge/dismiss", { method: "POST", body: { key: m.key } }); st.merges = st.merges.filter((x) => x !== m); drawMerges(); });
      return h("div", { class: "card merge-sug" },
        h("span", { class: "merge-ico" }, icon("box")),
        h("div", { class: "merge-text" },
          h("b", {}, `Ship together? ${m.names.length} orders for ${m.customer}`),
          h("div", { class: "small muted" }, `${m.names.join(" + ")} · ${m.items} item${m.items === 1 ? "" : "s"} · ${m.address}`)),
        h("div", { class: "row", style: { gap: "6px", marginLeft: "auto" } }, no, go));
    }));
  }

  function drawBulk(rows) {
    const picked = rows.filter((o) => st.selected.has(o.id));
    bulk.hidden = !picked.length;
    if (!picked.length) return;
    const policy = h("select", { class: "input", style: { width: "auto" }, "aria-label": "Service for these labels" },
      POLICIES.map(([v, t]) => h("option", { value: v, selected: v === st.policy }, t)));
    policy.onchange = () => { st.policy = policy.value; for (const o of visible()) fillQuote(o); drawBulk(visible()); };
    const quoted = picked.map((o) => [o, pickRate(quoteCache.get(quoteKey(o))?.rates, st.policy, o.plan)]).filter(([, r]) => r);
    const est = quoted.reduce((n, [, r]) => n + r.total, 0);
    const estMargin = quoted.filter(([o]) => !o.manual).reduce((n, [o, r]) => n + (o.shippingPaid - r.total), 0);
    const buy = h("button", { class: "btn primary" }, icon("printer"), `Buy ${picked.length} label${picked.length > 1 ? "s" : ""}`);
    buy.onclick = () => bulkBuy(picked, policy.value);
    const slips = h("button", { class: "btn" }, "Packing slips");
    slips.onclick = () => { openPackingSlips(picked.map((o) => o.id)); setTimeout(load, 1500); };
    const hold = h("button", { class: "btn" }, "Hold");
    hold.onclick = async () => {
      if (!(await holdDialog(picked))) return;
      st.selected.clear();
      load();
    };
    const pickups = picked.filter((o) => o.pickup && !o.pickupReadyAt && !o.pickedUpAt);
    const readyBtn = h("button", { class: "btn" }, icon("check"), `Mark ${pickups.length} ready for pickup`);
    readyBtn.onclick = busy(readyBtn, async () => {
      const failed = [];
      for (const o of pickups) {
        try { await api(`/shipping/pickup/${encodeURIComponent(o.id)}/ready`, { method: "POST", body: { name: o.name } }); }
        catch (e) { failed.push(`${o.name}: ${e.message}`); }
      }
      toast(failed.length ? `Not marked: ${failed.join("; ")}` : `${pickups.length} ready for pickup — Shopify emailed the customers`, failed.length > 0);
      st.selected.clear();
      load();
    });
    const together = h("button", { class: "btn", title: "One box and one label for these orders (same name and address)" }, icon("box"), "Ship together");
    together.onclick = busy(together, () => shipTogether(picked.map((o) => o.id), () => { st.selected.clear(); drawBulk(visible()); }));
    const release = h("button", { class: "btn" }, "Release");
    release.onclick = busy(release, async () => {
      await api("/shipping/holds", { method: "POST", body: { hold: false, orders: picked.map((o) => ({ id: o.id, name: o.name })) } });
      toast(`${picked.length} released`);
      st.selected.clear();
      load();
    });
    mount(bulk, h("b", {}, `${picked.length} selected`),
      quoted.length ? h("span", { class: "small", title: quoted.length < picked.length ? "Some selected orders have no quote yet" : null },
        `Est. ${money(est, "USD")} · `, h("span", { class: "margin " + (estMargin >= 0 ? "pos" : "neg") }, `${marginText(estMargin)} margin`),
        quoted.length < picked.length ? h("span", { class: "muted" }, ` (${quoted.length} of ${picked.length} quoted)`) : null) : null,
      h("div", { class: "row", style: { marginLeft: "auto" } }, pickups.length ? readyBtn : null,
        picked.some((o) => !o.pickup) ? [h("span", { class: "small muted" }, "Service"), policy, buy] : null,
        picked.length > 1 && picked.every((o) => !o.pickup && !o.hasLabel) ? together : null, slips,
        picked.some((o) => !o.hold) ? hold : null, picked.some((o) => o.hold) ? release : null,
        h("button", { class: "btn ghost icon-only", "aria-label": "Clear selection", onclick: () => { st.selected.clear(); draw(); } }, icon("x"))));
  }

  /** Buys labels one order at a time (keeps each request small and shows progress), then prints the batch. */
  async function bulkBuy(picked, policy) {
    const ready = picked.filter((o) => !o.hasLabel && !o.hold && !o.pickup);
    if (!ready.length) return toast(picked.every((o) => o.pickup) ? "Pickup orders don't need labels — use “Mark ready for pickup”" : "Those orders already have labels or are on hold", true);
    const total = ready.reduce((n, o) => n + (o.plan.weightKnown ? 0 : 1), 0);
    if (total && !confirm(`${total} order${total > 1 ? "s have" : " has"} no known weight and will be skipped. Continue?`)) return;
    const win = reserveWindow();
    const batch = newBatchId();
    const done = [];
    const failed = [];
    const unconfirmed = [];
    const bar = h("div", { class: "progress" }, h("i", { style: { width: "0%" } }));
    const status = h("div", { class: "small" });
    mount(progress, h("div", { class: "card", role: "status" }, h("div", { class: "row" }, spinner(), h("b", {}, "Buying labels…"), h("span", { class: "small muted" }, `Batch ${batch}`)), bar, status));
    for (const [i, o] of ready.entries()) {
      status.textContent = `${i + 1} of ${ready.length}: ${o.name}`;
      try {
        const r = await api("/shipping/labels/auto", { method: "POST", body: { orderId: o.id, policy, labelFormat: labelFormat(), batchId: batch } });
        done.push(r);
      } catch (e) {
        if (String(e.message).startsWith("ADDRESS:")) unconfirmed.push([o, e.message.replace(/^ADDRESS:\s*/, "")]);
        else failed.push(`${o.name}: ${e.message}`);
      }
      bar.firstChild.style.width = `${Math.round(((i + 1) / ready.length) * 100)}%`;
    }
    // Addresses the carrier couldn't confirm: one question for all of them (yes remembers each as correct)
    if (unconfirmed.length) {
      const list = unconfirmed.map(([, m]) => m.replace(/ — open it to (fix the address|review)$/, "")).join("\n");
      if (confirm(`The carrier couldn't confirm ${unconfirmed.length === 1 ? "this address" : `${unconfirmed.length} addresses`}:\n${list}\n\nAre they right? Buy anyway — each address is remembered as correct for future orders.`)) {
        for (const [o] of unconfirmed) {
          status.textContent = `${o.name} (address OK'd)`;
          try {
            done.push(await api("/shipping/labels/auto", { method: "POST", body: { orderId: o.id, policy, labelFormat: labelFormat(), batchId: batch, addressOk: true } }));
          } catch (e) {
            failed.push(`${o.name}: ${e.message}`);
          }
        }
      } else failed.push(...unconfirmed.map(([, m]) => m));
    }
    const spend = done.reduce((n, r) => n + r.cost, 0);
    mount(progress, h("div", { class: "card" },
      h("h2", {}, `${done.length} label${done.length === 1 ? "" : "s"} bought`, done.length ? h("span", { class: "muted", style: { fontWeight: 500 } }, ` · ${money(spend, "USD")}`) : null),
      failed.length ? h("div", { class: "notice bad", style: { marginTop: "10px", whiteSpace: "pre-line" } }, `${failed.length} not bought:\n${failed.join("\n")}`) : null,
      h("div", { class: "row", style: { marginTop: "12px" } },
        done.length ? h("button", { class: "btn primary", onclick: () => printLabels({ batch }).catch((e) => toast(e.message, true)) }, icon("printer"), "Print again") : null,
        h("button", { class: "btn ghost", onclick: () => mount(progress) }, "Dismiss"))));
    if (done.length) await printLabels({ batch }, win).catch((e) => toast(e.message, true));
    else if (win) win.close();
    st.selected.clear();
    load();
  }

  // "Updated 2 min ago", and a fresh look at Shopify every 3 minutes while nobody's mid-task
  const tick = () => { updated.textContent = st.loadedAt ? `Updated ${relTime(new Date(st.loadedAt).toISOString())}` : ""; };
  const ticker = setInterval(() => {
    tick();
    const idle = document.visibilityState === "visible" && !page && !st.selected.size && !st.q && !progress.childElementCount;
    if (idle && st.loadedAt && Date.now() - st.loadedAt > 3 * 60_000) load();
  }, 30_000);
  load();
  return () => { queueApi = null; clearInterval(ticker); };
}

// ---------------------------------------------------------------- Order page (one order, full window)

let page = null;

/** Removes ?order= from the address bar without leaving the Shipping page. */
function dropOrderParam() {
  const u = new URL(location.href);
  if (!u.searchParams.has("order")) return;
  u.searchParams.delete("order");
  u.searchParams.delete("ticket");
  history.replaceState(null, "", u.pathname + u.search + u.hash);
}

function closeOrderPage(keepUrl = false) {
  if (!page) return;
  page.el.remove();
  document.removeEventListener("keydown", page.keys, true);
  document.body.classList.remove("order-open", "order-nav");
  const id = page.orderId;
  page = null;
  if (keepUrl) return;
  dropOrderParam();
  if (queueApi?.stale) { queueApi.stale = false; queueApi.reload(); } // show the boxes chosen
  // Back on the queue, land on the row of the order last looked at
  const tr = [...document.querySelectorAll("tr[data-order]")].find((t) => t.dataset.order === id);
  if (tr) { tr.focus({ preventScroll: true }); tr.scrollIntoView({ block: "nearest" }); }
}

const typing = (e) => /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName) || e.target.isContentEditable;

/**
 * Full-window view of one order: ship-to, packages, service and the order itself, with
 * previous/next through the orders listed in the queue (↑/↓ or K/J), Esc to close, Ctrl+P to buy.
 */
async function openOrderPage(order, opts = {}) {
  const list = order ? opts.list ?? queueApi?.list() ?? [] : [];
  const at = order ? list.findIndex((x) => x.id === order.id) : -1;
  const go = (step) => {
    const next = list[at + step];
    if (next) openOrderPage(queueApi?.find(next.id) ?? next, { list }); // the queue's copy is fresher after a purchase
  };
  closeOrderPage(true);

  if (order) {
    const u = new URL(location.href);
    u.searchParams.set("order", order.id);
    if (opts.ticketId) u.searchParams.set("ticket", opts.ticketId);
    else u.searchParams.delete("ticket");
    history.replaceState(null, "", u.pathname + u.search);
  }

  const navBtn = (step, ic, label, key) => h("button", { class: "btn sm icon-only", "aria-label": label, title: `${label} (${key})`, disabled: at < 0 || !list[at + step], onclick: () => go(step) }, icon(ic));
  const body = h("div", { class: "op-body" });
  const scroller = h("div", { class: "op-scroll" }, body);
  const el = h("div", { class: "order-page", role: "dialog", "aria-modal": "true", "aria-label": order ? `Order ${order.name}` : "New label" },
    h("div", { class: "op-bar" },
      h("button", { class: "btn sm ghost icon-only op-menu", "aria-label": "Show or hide the menu", title: "Show or hide the side menu", onclick: toggleOrderNav }, icon("sidebar")),
      h("nav", { class: "op-crumbs", "aria-label": "Breadcrumb" },
        h("button", { class: "linkish", onclick: () => closeOrderPage() }, "Shipping"),
        h("span", { class: "sep" }, "/"),
        h("span", {}, order ? order.name : "New label")),
      h("div", { class: "row op-nav" },
        at >= 0 ? h("span", { class: "small muted op-count" }, `${at + 1} / ${list.length}`) : null,
        at >= 0 ? navBtn(-1, "up", "Previous order", "↑") : null,
        at >= 0 ? navBtn(1, "down", "Next order", "↓") : null,
        h("button", { class: "btn sm", onclick: () => closeOrderPage() }, "Close", h("kbd", {}, "Esc")))),
    scroller);

  const keys = (e) => {
    if (e.defaultPrevented) return;
    if (document.querySelector(".modal, .pop")) return; // a dialog (e.g. Email customer) is open: its keys are its own
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "p") {
      e.preventDefault();
      page?.buy?.();
      return;
    }
    if (e.key === "Escape") {
      if (document.querySelector(".pop, .modal")) return; // let an open menu or dialog close first
      if (typing(e)) return e.target.blur();
      e.preventDefault();
      closeOrderPage();
      return;
    }
    if (typing(e) || e.altKey || e.ctrlKey || e.metaKey) return;
    if (e.key === "ArrowUp" || e.key === "k") { e.preventDefault(); go(-1); }
    if (e.key === "ArrowDown" || e.key === "j") { e.preventDefault(); go(1); }
  };
  document.addEventListener("keydown", keys, true);
  document.body.classList.add("order-open");
  document.body.classList.toggle("order-nav", orderNavOn());
  document.body.append(el);
  page = { el, keys, buy: null, orderId: order?.id };
  el.tabIndex = -1;
  el.focus({ preventScroll: true });

  mount(body, skeletonRows(6));
  let presets = [];
  try {
    presets = (await api("/shipping/presets")).presets;
  } catch { /* fine */ }
  if (page?.el !== el) return; // moved on while loading
  buildLabelForm(body, order, presets, { ...opts, list });
}

const WEIGHT_TO_LB = { POUNDS: 1, OUNCES: 1 / 16, KILOGRAMS: 2.20462, GRAMS: 0.00220462 };
const lineWeight = (l) => {
  const w = l.variant?.inventoryItem?.measurement?.weight;
  return w && w.value > 0 ? w.value * (WEIGHT_TO_LB[w.unit] ?? 1) : null;
};

export function addressFromOrder(o) {
  const a = o.shippingAddress || {};
  return { name: a.name || "", company: a.company || "", phone: a.phone || o.phone || "", address1: a.address1 || "", address2: a.address2 || "", city: a.city || "", state: a.provinceCode || "", zip: a.zip || "", country: a.countryCodeV2 || "US", residential: !a.company };
}

/** Shown instead of rates when our own return address has no phone: add it here and carry on. */
function shipFromPhoneFix(message, done) {
  const input = h("input", { class: "input", type: "tel", placeholder: "e.g. (813) 555-0123", autocomplete: "tel", "aria-label": "Your business phone number" });
  const save = h("button", { class: "btn primary sm" }, "Save & get rates");
  save.onclick = busy(save, async () => {
    const r = await api("/shipping/ship-from/phone", { method: "POST", body: { phone: input.value } });
    toast(`Ship-from phone saved: ${r.phone}`);
    done();
  });
  input.addEventListener("keydown", (e) => { if (e.key === "Enter") save.click(); });
  return h("div", { class: "notice info" },
    h("b", {}, message),
    h("div", { class: "row", style: { marginTop: "10px", gap: "8px", flexWrap: "nowrap" } }, input, save),
    h("div", { class: "small", style: { marginTop: "6px" } }, "Saved to Settings → Shipping, so you only do this once. Any format works — it's cleaned up for the carriers."));
}

/**
 * Voids a label with the carrier and undoes its Shopify fulfillment, after saying what will happen.
 * Returns true when voided.
 */
async function voidLabelFlow(l) {
  const redo = !!l.redo;
  const refund = redo || !!l.easypost || (l.carrier && l.carrier !== "UPS");
  const name = l.carrier || "UPS";
  const msg = [
    redo
      ? `Void this ${name} label${l.order_name ? ` for ${l.order_name}` : ""}? Redo cancels it with ${name} and refunds your Redo labels balance once ${name} confirms it wasn't used.`
      : refund
      ? `Void this ${name} label${l.order_name ? ` for ${l.order_name}` : ""}? The postage is refunded to your EasyPost wallet once ${name} confirms it wasn't used (USPS takes about 2–4 weeks; void within 30 days).`
      : `Void this UPS label${l.order_name ? ` for ${l.order_name}` : ""}? UPS cancels it and you're not charged (it must not have been scanned by UPS yet; up to 90 days).`,
    l.fulfilled ? "The order will be marked unfulfilled in Shopify again so you can ship it with a new label. (The customer isn't emailed.)" : "",
    "Throw away the printed label so it can't be used.",
  ].filter(Boolean).join("\n\n");
  if (!confirm(msg)) return false;
  const r = await api(`/shipping/labels/${l.id}/void`, { method: "POST" });
  const parts = [redo ? `Refund requested through Redo` : refund ? `Refund requested from ${name} through EasyPost` : "Label voided with UPS — no charge"];
  if (r.shopify === "cancelled") parts.push("order is unfulfilled in Shopify again");
  else if (r.shopify === "not_found") parts.push("no matching Shopify fulfillment to undo");
  else if (r.shopify && r.shopify !== "skipped") parts.push(`but undoing the Shopify fulfillment failed (${r.shopify}) — cancel it in Shopify`);
  toast(parts.join(" · "), r.shopify && !["cancelled", "not_found", "skipped"].includes(r.shopify));
  queueApi?.reload();
  return true;
}

/** In-store pickup on the order page: pack it, mark it ready (Shopify emails the customer), then picked up. */
function pickupCard(o, reopen) {
  const el = h("section", { class: "card op-card pickup-card" });
  const when = (iso) => fullTime(iso);
  const step = (n, label, done, current) => h("div", { class: "pickup-step" + (done ? " done" : current ? " current" : "") }, h("span", { class: "dot" }, done ? icon("check") : String(n)), label);
  const ready = h("button", { class: "btn primary" }, icon("check"), "Mark ready for pickup", h("kbd", {}, navigator.platform?.startsWith("Mac") ? "⌘P" : "Ctrl+P"));
  ready.onclick = busy(ready, async () => {
    await api(`/shipping/pickup/${encodeURIComponent(o.id)}/ready`, { method: "POST", body: { name: o.name } });
    o.pickupReadyAt = new Date().toISOString();
    toast(`${o.name} is ready for pickup — Shopify emailed the customer`);
    queueApi?.reload();
    reopen();
  });
  const picked = h("button", { class: "btn primary" }, icon("check"), "Mark picked up");
  picked.onclick = busy(picked, async () => {
    if (!confirm(`Mark ${o.name} as picked up? It's marked fulfilled in Shopify.`)) return;
    await api(`/shipping/pickup/${encodeURIComponent(o.id)}/picked-up`, { method: "POST", body: { name: o.name } });
    o.pickedUpAt = new Date().toISOString();
    toast(`${o.name} picked up — fulfilled in Shopify`);
    queueApi?.reload();
    reopen();
  });
  const slip = h("button", { class: "btn", onclick: () => openPackingSlips([o.id]) }, icon("printer"), "Packing slip");
  mount(el,
    h("div", { class: "op-card-head" }, h("h3", {}, "In-store pickup"), h("span", { class: "small muted" }, o.requestedService || "")),
    h("div", { class: "pickup-steps" },
      step(1, "Pack it", !!o.pickupReadyAt || !!o.slipPrinted, !o.pickupReadyAt),
      step(2, "Ready for pickup", !!o.pickupReadyAt, !o.pickupReadyAt),
      step(3, "Picked up", !!o.pickedUpAt, !!o.pickupReadyAt && !o.pickedUpAt)),
    o.pickedUpAt
      ? h("div", { class: "notice good" }, `Picked up ${when(o.pickedUpAt)} — fulfilled in Shopify.`)
      : o.pickupReadyAt
        ? h("div", { class: "stack", style: { gap: "10px" } },
          h("p", { class: "small muted", style: { margin: 0 } }, `Marked ready ${when(o.pickupReadyAt)} — Shopify emailed the customer. When they collect it, mark it picked up.`),
          h("div", { class: "row" }, picked, slip))
        : h("div", { class: "stack", style: { gap: "10px" } },
          h("p", { class: "small muted", style: { margin: 0 } }, "No shipping label needed. Pack the order, then mark it ready — Shopify sends the customer its “ready for pickup” email."),
          h("div", { class: "row" }, ready, slip)));
  return el;
}

/** "Labels for this order" on the order page: reprint or void what was bought. */
function orderLabelsCard(o, onChange) {
  const el = h("section", { class: "card op-card", hidden: true });
  const load = async () => {
    const { labels } = await api(`/shipping/labels?order=${encodeURIComponent(o.id)}`).catch(() => ({ labels: [] }));
    if (!labels.length) { el.hidden = true; return; }
    el.hidden = false;
    mount(el,
      h("div", { class: "op-card-head" }, h("h3", {}, `Labels for this order · ${labels.length}`),
        h("span", { class: "small muted" }, "Void a label you won't use so you're not charged for it")),
      h("div", { class: "stack", style: { gap: "8px" } }, labels.map((l) => {
        const voided = l.status === "voided";
        const voidBtn = h("button", { class: "btn sm ghost danger" }, "Void");
        voidBtn.onclick = busy(voidBtn, async () => { if (await voidLabelFlow(l)) { await load(); onChange?.(); } });
        return h("div", { class: "op-label" + (voided ? " voided" : "") },
          h("div", { style: { minWidth: 0 } },
            h("b", {}, l.service_name), " · ", money(l.cost, l.currency),
            voided ? h("span", { class: "badge bad", style: { marginLeft: "6px" } }, "Voided") : l.fulfilled ? h("span", { class: "badge good", style: { marginLeft: "6px" } }, "Fulfilled in Shopify") : null,
            h("div", { class: "small muted" }, `${relTime(l.created_at)}${l.agent_name ? ` by ${l.agent_name}` : ""} · `,
              l.tracking_numbers.map((n, i) => [i ? ", " : "", h("a", { href: trackHref(n, l.carrier), target: "_blank", rel: "noopener" }, n)]))),
          voided ? null : h("div", { class: "row", style: { gap: "6px", flexWrap: "nowrap" } },
            l.fulfilled ? null : (() => {
              const b = h("button", { class: "btn sm primary", title: "Mark the order fulfilled in Shopify with this label's tracking (emails the customer)" }, "Mark fulfilled in Shopify");
              b.onclick = busy(b, async () => {
                await api(`/shipping/labels/${l.id}/fulfill`, { method: "POST", body: { notifyCustomer: true } });
                toast("Marked fulfilled in Shopify — the customer gets the shipping email");
                await load();
                queueApi?.reload();
              });
              return b;
            })(),
            h("button", { class: "btn sm", onclick: () => printLabels({ ids: [l.id] }).catch((e) => toast(e.message, true)) }, icon("printer"), "Print"),
            l.invoice && !voided ? h("button", { class: "btn sm ghost", onclick: () => openCommercialInvoice({ shipmentId: l.id }).catch((e) => toast(e.message, true)) }, "Invoice") : null,
            voidBtn));
      })));
  };
  load();
  el.reload = load;
  return el;
}

/** "Email customer" from the order page: a new email about this order that becomes a Shipping ticket. */
async function emailCustomer(o) {
  const { newEmail } = await import("./composer.js");
  const a = o.shippingAddress || {};
  const name = a.name || o.customer?.displayName || "";
  const first = name.split(/\s+/)[0] || "there";
  const hi = `Hi ${first},\n\n`;
  const addr = [a.name, a.company, a.address1, a.address2, [a.city, a.provinceCode, a.zip].filter(Boolean).join(" "), a.countryCodeV2 && a.countryCodeV2 !== "US" ? a.country : ""].filter(Boolean).join("\n");
  const items = o.lineItems.nodes;
  const boxes = o.plan?.boxes?.length ?? 1;
  const starters = [
    { label: "Delay", text: `${hi}Thanks for your order ${o.name}! It's taking a little longer to ship than we'd like — we expect it to go out in the next few days, and you'll get tracking as soon as it does.\n\nThanks for your patience!` },
    { label: "Check address", text: `${hi}Before we ship order ${o.name}, could you confirm your shipping address? We have:\n\n${addr}\n\nIf anything needs changing, just reply to this email.` },
    { label: "Out of stock", text: `${hi}One of the items in order ${o.name}${items[0] ? ` (${items[0].title})` : ""} is out of stock right now. We can ship the rest now and send it when it's back, or hold the order so everything ships together — which would you prefer?` },
    boxes > 1 ? { label: "Split shipment", text: `${hi}Your order ${o.name} is shipping in ${boxes} boxes, so you'll get a separate tracking number for each. They may arrive on different days.` } : null,
    o.pickup ? { label: "Ready for pickup", text: `${hi}Your order ${o.name} is ready for pickup! Come by any time during our open hours and let us know your name or order number.` } : null,
  ].filter(Boolean);
  newEmail({
    to: o.email || "",
    subject: `Your Tuft the World order ${o.name}`,
    body: hi,
    order: { name: o.name, customer: name || o.email },
    starters,
    tags: ["Shipping"],
  });
}

// ---- Holds: "until I release it" or until a day, when the order comes back to the queue by itself
const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const addDays = (n) => { const d = new Date(); d.setDate(d.getDate() + n); return d; };
const nextWeekday = (wd) => { const d = new Date(); d.setDate(d.getDate() + (((wd - d.getDay() + 7) % 7) || 7)); return d; };
export const holdDate = (s) => (s ? new Date(`${s}T12:00:00`).toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" }) : "");

/** Asks for a note and how long to hold; resolves true when held. */
function holdDialog(orders) {
  return new Promise((resolve) => {
    let done = false;
    let until = null;
    const note = h("input", { class: "input", placeholder: "Why? e.g. Waiting on yarn restock", maxlength: 500 });
    const date = h("input", { class: "input", type: "date", min: ymd(addDays(1)), style: { width: "auto" } });
    const when = h("div", { class: "small muted" });
    const chips = h("div", { class: "row", style: { gap: "6px" } });
    const choices = [["Until I release it", null], ["Tomorrow", ymd(addDays(1))], ["3 days", ymd(addDays(3))], ["Next Monday", ymd(nextWeekday(1))], ["1 week", ymd(addDays(7))], ["2 weeks", ymd(addDays(14))]];
    const paint = () => {
      mount(chips, choices.map(([label, v]) => h("button", { class: "view-chip" + (until === v ? " active" : ""), onclick: () => { until = v; date.value = v ?? ""; paint(); } }, label)));
      when.textContent = until ? `Hidden from the queue until ${holdDate(until)}, then it's back in Ready to ship.` : "Stays in On hold until someone releases it.";
    };
    date.onchange = () => { until = date.value || null; paint(); };
    paint();
    const save = h("button", { class: "btn primary" }, "Hold");
    save.onclick = busy(save, async () => {
      await api("/shipping/holds", { method: "POST", body: { hold: true, note: note.value.trim(), until, orders: orders.map((o) => ({ id: o.id, name: o.name })) } });
      toast(`${orders.length === 1 ? orders[0].name : `${orders.length} orders`} on hold${until ? ` until ${holdDate(until)}` : ""}`);
      done = true;
      document.querySelector(".modal")?.remove();
      resolve(true);
    });
    modal(orders.length === 1 ? `Hold ${orders[0].name}` : `Hold ${orders.length} orders`, h("div", { class: "stack" },
      h("label", { class: "field" }, "Note (optional)", note),
      h("div", { class: "field" }, "How long", chips, h("div", { class: "row", style: { gap: "8px", marginTop: "6px" } }, h("span", { class: "small" }, "or pick a day:"), date)),
      when,
      h("div", { class: "row" }, save, h("button", { class: "btn ghost", onclick: () => document.querySelector(".modal")?.remove() }, "Cancel"))),
    { width: 520, onClose: () => { if (!done) resolve(false); } });
    setTimeout(() => note.focus(), 30);
  });
}

const marginText = (m) => `${m >= 0 ? "+" : "−"}${money(Math.abs(m), "USD")}`;

function buildLabelForm(root, o, presets, opts) {
  const plan = o?.plan;
  // Orders shipping together: one combined order; choices are saved under the group, not the first order
  const merge = o?.merge ?? null;
  const draftId = merge?.key ?? o?.id;
  const reload = async () => (merge ? api(`/shipping/merge/order?ids=${merge.ids.map(encodeURIComponent).join(",")}`) : api(`/shipping/orders/${encodeURIComponent(o.id)}`));
  const s = {
    to: o ? addressFromOrder(o) : { ...EMPTY_TO },
    parcels: [],
    signature: plan?.signature || "",
    rates: [],
    rate: null,
    wantCode: null,
  };
  const round1 = (n) => Math.round(n * 10) / 10;
  // qty = how many ship in this label; ordered = how many the order still needs (they differ when shipping part of it)
  const lines = o ? o.lineItems.nodes.map((l) => ({ id: l.id, title: l.title + (l.variantTitle ? ` · ${l.variantTitle}` : ""), qty: l.quantity, ordered: l.quantity, lb: lineWeight(l), image: l.image?.url })) : [];
  const partialActive = () => lines.some((l) => l.qty < l.ordered);
  const weightsKnown = lines.length > 0 && lines.every((l) => l.lb !== null);
  const defaultBox = presets.find((b) => b.is_default) ?? presets[0];
  const allIn = () => Object.fromEntries(lines.map((l) => [l.id, l.qty]));
  if (plan) {
    const boxes = plan.boxes?.length ? plan.boxes : [{ preset: plan.preset, parcel: plan.parcel, items: allIn() }];
    s.parcels = boxes.map((b) => ({
      preset: b.preset?.id ?? "", length: b.parcel.length, width: b.parcel.width, height: b.parcel.height,
      weight: plan.weightKnown ? b.parcel.weight : "",
      alloc: Object.fromEntries(lines.map((l) => [l.id, b.items?.[l.id] ?? 0])),
      auto: false,
    }));
  }
  else s.parcels = [{ preset: defaultBox?.id ?? "", length: defaultBox?.length ?? "", width: defaultBox?.width ?? "", height: defaultBox?.height ?? "", weight: "", alloc: allIn(), auto: false }];
  // Choices already made for this order (boxes, split, service, signature, address)
  const draft = o ? drafts.get(draftId) ?? o.draft : null;
  if (o && draft?.customs?.items?.length) {
    const qty = new Map(lines.map((l) => [l.id, l.ordered]));
    const items = draft.customs.items.filter((i) => !i.lineId || qty.has(i.lineId)).map((i) => (i.lineId ? { ...i, qty: qty.get(i.lineId) } : i));
    if (items.length) s.customs = { ...draft.customs, items };
  }
  if (draft?.boxes?.length) {
    s.parcels = draft.boxes.map((b) => ({
      preset: b.presetId ?? "", length: b.length || "", width: b.width || "", height: b.height || "", weight: b.weight || "",
      alloc: Object.fromEntries(lines.map((l) => [l.id, b.items?.[l.id] ?? 0])), auto: false,
    }));
    // a line added to the order since goes in the first box
    for (const l of lines) if (!s.parcels.some((p) => p.alloc[l.id])) s.parcels[0].alloc[l.id] = l.qty;
    if (draft.signature !== undefined) s.signature = draft.signature === "none" ? "" : draft.signature || "";
    if (draft.service) s.wantCode = draft.service;
    if (draft.to) s.to = { ...s.to, ...draft.to };
  }

  // ---- Save choices as they're made, so moving to another order (or bulk buying) keeps them
  let saveTimer;
  const savedEl = h("span", { class: "small muted op-saved" });
  const draftNow = () => ({
    boxes: s.parcels.map((p) => ({ presetId: p.preset ? Number(p.preset) : null, length: +p.length || 0, width: +p.width || 0, height: +p.height || 0, weight: +p.weight || null, items: { ...p.alloc } })),
    // "No signature" on an order a rule flags is remembered as "none", so it doesn't come back
    signature: s.signature || (plan?.rules?.signature ? "none" : undefined),
    service: s.rate?.serviceCode ?? s.wantCode ?? null,
    to: s.toEdited ? s.to : null,
    customs: isIntl() && s.customs ? s.customs : null,
  });
  const remember = () => {
    if (!o || s.bought) return;
    const d = draftNow();
    drafts.set(draftId, d);
    if (queueApi) queueApi.stale = true;
    savedEl.textContent = "Saving…";
    clearTimeout(saveTimer);
    saveTimer = setTimeout(async () => {
      try {
        await api(`/shipping/drafts/${encodeURIComponent(draftId)}`, { method: "PUT", body: draftNow() });
        savedEl.textContent = merge ? "Saved for these orders" : "Saved for this order";
      } catch (e) {
        savedEl.textContent = "";
        toast(`Couldn't save your choices: ${e.message}`, true);
      }
    }, 600);
  };
  if (draft?.to) s.toEdited = true;
  if (draft) savedEl.textContent = "Your saved choices";
  const resetDraft = async () => {
    clearTimeout(saveTimer);
    await api(`/shipping/drafts/${encodeURIComponent(draftId)}`, { method: "DELETE" });
    drafts.delete(draftId);
    const { order } = await reload();
    if (queueApi) queueApi.stale = true;
    openOrderPage(order, opts);
  };
  const paid = o && !o.manual ? o.shippingPaid : null; // a saved label order has no sale behind it
  const split = () => s.parcels.length > 1;
  const boxWeight = (p) => presets.find((b) => String(b.id) === String(p.preset))?.weight ?? 0;
  /** Box weight + items allocated to it (only when every product has a Shopify weight). */
  const autoWeight = (p) => round1(Math.max(0.1, boxWeight(p) + lines.reduce((n, l) => n + (p.alloc[l.id] || 0) * l.lb, 0)));
  const reweigh = () => { if (weightsKnown) for (const p of s.parcels) if (p.auto) p.weight = autoWeight(p); };

  // ---- Rates load by themselves and refresh when anything that changes the price changes
  // ---- Customs (international): one line per product, remembered per product once entered
  const customsEl = h("div");
  const CONTENTS = [["merchandise", "Merchandise (sold)"], ["gift", "Gift"], ["sample", "Sample"], ["returned_goods", "Returned goods"], ["documents", "Documents"], ["other", "Other"]];
  const loadCustoms = async () => {
    if (!o || s.customs) return drawCustoms();
    try {
      s.customs = await customsFor(o);
    } catch (e) {
      toast(`Couldn't load customs defaults: ${e.message}`, true);
    }
    drawCustoms();
    quote(0);
  };
  const customsProblems = () => {
    const c = s.customs;
    if (!c) return [];
    const out = [];
    c.items.forEach((i, n) => { if (!i.description.trim()) out.push(`Item ${n + 1} needs a description`); });
    const by = {};
    for (const i of c.items) by[i.hsCode || "?"] = (by[i.hsCode || "?"] ?? 0) + i.qty * i.unitValue;
    for (const [code, v] of Object.entries(by)) if (v > 2500) out.push(`Items under HS ${code} total ${money(v, "USD")} — over $2,500 needs an export filing (AES) first`);
    return out;
  };
  let valuePct = 100;
  function drawCustoms() {
    if (!isIntl()) return mount(customsEl);
    const c = s.customs;
    if (!c) return mount(customsEl, h("div", { class: "notice", style: { marginTop: "16px" } }, o ? "Loading customs details…" : "Customs: open this from an order to fill in the items."));
    const total = () => c.items.reduce((n, i) => n + i.qty * i.unitValue, 0);
    const totalEl = h("span", { class: "small muted" });
    const lineTotals = new Map();
    const drawTotals = () => {
      totalEl.textContent = `Declared value ${money(total(), "USD")}`;
      for (const [i, el] of lineTotals) el.textContent = money(i.qty * i.unitValue, "USD");
    };
    const onEdit = () => { quote(900); drawProblems(); drawTotals(); remember(); };
    // What each line sold for, to scale values from (or go back to)
    const paidEach = (i) => {
      const l = o?.lineItems.nodes.find((x) => x.id === i.lineId);
      return Number(l?.discountedUnitPriceAfterAllDiscountsSet?.shopMoney.amount ?? i.unitValue);
    };
    const pct = h("input", { class: "input", type: "number", min: "0", max: "100", step: "1", value: String(valuePct), style: { width: "70px" }, "aria-label": "Percent of price paid" });
    const applyPct = () => {
      valuePct = Math.max(0, Number(pct.value) || 0);
      const k = valuePct / 100;
      for (const i of c.items) i.unitValue = Math.round(paidEach(i) * k * 100) / 100;
      drawCustoms();
      quote(900);
      remember();
    };
    const copiesSel = h("select", { class: "input", style: { width: "auto" }, "aria-label": "Copies" }, [1, 2, 3, 4, 5].map((n) => h("option", { value: n, selected: n === invoiceCopies() }, `${n} cop${n === 1 ? "y" : "ies"}`)));
    copiesSel.onchange = () => setInvoiceCopies(Number(copiesSel.value));
    const printInvoice = h("button", { class: "btn sm" }, icon("printer"), "Print commercial invoice");
    printInvoice.onclick = () => {
      const p = customsProblems();
      if (p.length) return toast(p[0], true);
      if (!c.items.some((i) => i.qty > 0)) return toast("Nothing on the customs list", true);
      const list = partialActive()
        ? { ...c, items: c.items.map((i) => ({ ...i, qty: lines.find((l) => l.id === i.lineId)?.qty ?? i.qty })).filter((i) => i.qty > 0) }
        : c;
      openCommercialInvoice({ body: {
        to: s.to, customs: list, orderName: o?.name, packages: s.parcels.length,
        weightLb: s.parcels.reduce((n, p) => n + (+p.weight || 0), 0) || undefined,
      } }).catch((e) => toast(e.message, true));
    };
    const sel = (key, options) => {
      const el = h("select", { class: "input" }, options.map(([v, t]) => h("option", { value: v, selected: c[key] === v }, t)));
      el.onchange = () => { c[key] = el.value; onEdit(); };
      return el;
    };
    const probEl = h("div");
    const drawProblems = () => {
      const p = customsProblems();
      mount(probEl, p.length ? h("div", { class: "notice bad", style: { marginTop: "10px" } }, p.map((x) => h("div", {}, x))) : null);
    };
    drawProblems();
    mount(customsEl, h("div", { class: "customs card" },
      h("div", { class: "row", style: { justifyContent: "space-between", marginBottom: "6px" } },
        h("b", {}, "Customs & commercial invoice"), totalEl),
      h("p", { class: "small muted", style: { margin: "0 0 10px" } }, "Describe each item plainly (e.g. “Acrylic yarn”, “Tufting gun”). What you enter is remembered for next time. HS codes from Shopify are filled in automatically."),
      h("div", { class: "tbl-wrap" }, h("table", { class: "tbl customs-tbl" },
        h("thead", {}, h("tr", {}, ["Item", "Customs description", "HS code", "Made in", "Qty", "Value each", "Line total"].map((x, n) => h("th", { class: n >= 4 ? "num" : "" }, x)))),
        h("tbody", {}, c.items.map((i) => {
          const inp = (key, attrs = {}) => {
            const el = h("input", { class: "input", value: i[key] ?? "", ...attrs });
            el.oninput = () => { i[key] = attrs.type === "number" ? Number(el.value) || 0 : key === "origin" ? el.value.toUpperCase() : el.value; onEdit(); };
            return el;
          };
          const line = lines.find((l) => l.id === i.lineId);
          return h("tr", {},
            h("td", { class: "small" }, line?.title ?? i.description),
            h("td", {}, inp("description", { maxlength: 35, placeholder: "e.g. Acrylic yarn" })),
            h("td", {}, inp("hsCode", { inputmode: "numeric", placeholder: "Optional", maxlength: 10, style: { width: "110px" } })),
            h("td", {}, inp("origin", { maxlength: 2, style: { width: "56px" } })),
            h("td", { class: "num" }, i.qty),
            h("td", { class: "num" }, inp("unitValue", { type: "number", min: "0", step: "0.01", style: { width: "90px" }, "aria-label": "Value each (USD)" })),
            (() => { const el = h("td", { class: "num" }); lineTotals.set(i, el); return el; })());
        })))),
      h("div", { class: "row customs-tools", style: { marginTop: "10px", gap: "8px", flexWrap: "wrap" } },
        h("span", { class: "small muted" }, "Set every value to"), pct, h("span", { class: "small muted" }, "% of the price paid"),
        h("button", { class: "btn sm ghost", onclick: applyPct }, "Apply"),
        h("span", { style: { flex: "1" } }),
        copiesSel, printInvoice),
      h("div", { class: "grid3", style: { marginTop: "10px" } },
        h("label", { class: "field" }, "Contents", sel("contents", CONTENTS)),
        h("label", { class: "field" }, "Duties & taxes paid by", sel("dutiesPaidBy", [["recipient", "Customer (on delivery)"], ["sender", "Us (UPS bills our account)"]])),
        h("label", { class: "field" }, "If it can't be delivered", sel("nonDelivery", [["return", "Return to us"], ["abandon", "Abandon"]]))),
      probEl));
    drawTotals();
  }

  const ratesEl = h("div");
  let seq = 0;
  let timer;
  const isIntl = () => (s.to.country || "US").trim().toUpperCase() !== "US";
  const ready = () => ["name", "address1", "city", "country", ...(["US", "CA"].includes((s.to.country || "US").toUpperCase()) ? ["state", "zip"] : [])].every((k) => String(s.to[k] ?? "").trim())
    && s.parcels.every((p) => +p.length > 0 && +p.width > 0 && +p.weight > 0)
    && (!isIntl() || !!s.customs);
  const quote = (delay = 600) => {
    clearTimeout(timer);
    drawTotalWeight();
    if (s.rate) s.wantCode = s.rate.serviceCode;
    if (!ready()) { s.rates = []; s.rate = null; drawRates(); return; }
    ratesEl.classList.add("refreshing");
    timer = setTimeout(fetchRates, delay);
  };
  async function fetchRates() {
    const my = ++seq;
    if (!s.rates.length) mount(ratesEl, h("div", { class: "rates-card" }, h("div", { class: "row small muted" }, spinner(), "Getting rates…")));
    try {
      const { rates, redo } = await api("/shipping/rates", { method: "POST", body: { to: s.to, parcels: s.parcels.map(cleanParcel), signature: s.signature || undefined, customs: isIntl() ? s.customs : undefined } });
      if (my !== seq) return;
      s.rates = rates;
      s.redoCompare = redo ?? null;
      const want = s.wantCode ?? plan?.service;
      const fastest = [...rates].filter((r) => r.days).sort((x, y) => x.days - y.days || x.total - y.total)[0];
      s.rate = (want === "fastest" ? fastest : rates.find((r) => r.serviceCode === want || r.alt?.includes(want))) ?? rates[0] ?? null;
      drawRates();
    } catch (e) {
      if (my !== seq) return;
      s.rates = [];
      s.rate = null;
      if (/ship-from \(return\) address needs a phone/.test(e.message)) return mount(ratesEl, shipFromPhoneFix(e.message, () => quote(0)));
      mount(ratesEl, h("div", { class: "notice bad" }, e.message, " ", h("button", { class: "btn sm", onclick: () => quote(0) }, "Try again")));
    } finally {
      if (my === seq) ratesEl.classList.remove("refreshing");
    }
  }
  const cleanParcel = (p) => ({
    length: p.length, width: p.width, height: p.height, weight: p.weight,
    presetId: p.preset ? Number(p.preset) : undefined,
    box: presets.find((b) => String(b.id) === String(p.preset))?.name,
    contents: split() || partialActive() ? lines.filter((l) => p.alloc[l.id] > 0).map((l) => ({ id: l.id, title: l.title, qty: p.alloc[l.id] })) : undefined,
  });

  const inputs = {};
  const field = (label, key, attrs = {}) => {
    const input = h("input", { class: "input", value: s.to[key] ?? "", ...attrs });
    inputs[key] = input;
    input.addEventListener("input", () => { s.to[key] = input.value; s.toEdited = true; remember(); if (key === "country") loadCustoms(); quote(900); verifySoon(1200); });
    return h("label", { class: "field" }, label, input);
  };

  // ---- Address check (UPS Address Validation, or EasyPost): verified / suggested fix / not found
  const addrEl = h("div", { class: "addr-check" });
  let resBox = null;
  let resTouched = false;
  let vseq = 0;
  let vtimer;
  const fmtAddr = (a) => [a.address1, a.address2, `${a.city}, ${a.state} ${a.zip}`].filter(Boolean).join(", ");
  const applyAddress = (a) => {
    for (const k of ["address1", "address2", "city", "state", "zip", "country"]) {
      s.to[k] = a[k] ?? "";
      if (inputs[k]) inputs[k].value = s.to[k];
    }
    toast("Address updated for this label");
    s.toEdited = true;
    remember();
    quote(0);
    verifySoon(0);
  };
  const drawCheck = (r) => {
    s.addr = r;
    if (!r) return mount(addrEl);
    if (r.residential !== null && r.residential !== undefined && !resTouched && resBox) {
      if (s.to.residential !== r.residential) { s.to.residential = r.residential; resBox.checked = r.residential; quote(0); }
    }
    const kind = { valid: "good", corrected: "warn", ambiguous: "warn", invalid: "bad", unchecked: "muted" }[r.status] ?? "muted";
    const recheck = h("button", { class: "btn sm ghost", onclick: () => verifySoon(0, true) }, "Check again");
    mount(addrEl, h("div", { class: `addr-note ${kind}` },
      h("div", { class: "row", style: { gap: "8px", flexWrap: "nowrap", alignItems: "flex-start" } },
        icon(r.status === "valid" ? "check" : r.status === "unchecked" ? "info" : "spam"),
        h("div", { style: { flex: 1, minWidth: 0 } },
          h("b", {}, r.message),
          r.residential !== null && r.residential !== undefined && r.status !== "invalid" ? h("span", { class: "small" }, ` · ${r.residential ? "residential" : "business"} address`) : null,
          r.status === "invalid" ? h("div", { class: "small" }, "Double-check it with the customer before buying a label — a wrong address costs a correction fee or a return.") : null,
          r.status === "corrected" && r.suggestion ? h("div", { class: "suggest" }, h("span", { class: "small" }, "Suggested: "), h("b", {}, fmtAddr(r.suggestion)),
            h("button", { class: "btn sm", onclick: () => applyAddress(r.suggestion) }, "Use this address")) : null,
          r.status === "ambiguous" ? h("div", { class: "stack", style: { gap: "4px", marginTop: "6px" } }, (r.candidates ?? [r.suggestion]).filter(Boolean).map((cand) =>
            h("button", { class: "btn sm ghost cand", onclick: () => applyAddress(cand) }, fmtAddr(cand)))) : null),
        r.status !== "valid" ? h("div", { class: "stack", style: { gap: "4px", alignItems: "flex-end" } }, recheck, r.status !== "unchecked" ? trustBtn() : null) : null)));
  };
  // The team knows the address is right (shipped there before, a new building…): stop the carrier's check from blocking it
  const trustBtn = () => {
    const b = h("button", { class: "btn sm", title: "Remember this address as correct, so the carrier's check never blocks a label to it again" }, icon("check"), "This address is correct");
    b.onclick = busy(b, async () => {
      const r = await api("/shipping/address/trust", { method: "POST", body: { address: s.to } });
      drawCheck(r);
      toast("Address marked correct");
    });
    return b;
  };
  const verifySoon = (delay = 800, fresh = false) => {
    clearTimeout(vtimer);
    vtimer = setTimeout(async () => {
      const my = ++vseq;
      if (!s.to.address1 || !s.to.city || !s.to.zip) return drawCheck(null);
      try {
        const r = await api("/shipping/verify-address", { method: "POST", body: { address: s.to, fresh } });
        if (my === vseq) drawCheck(r);
      } catch (e) {
        if (my === vseq) drawCheck({ status: "unchecked", residential: null, message: e.message });
      }
    }, delay);
  };

  // ---- Items & boxes: the boxes across the top, every item below with which box it goes in
  const boxesEl = h("div", { class: "pack-boxes" });
  const itemsEl = h("div");
  const packHeadEl = h("div", { class: "row", style: { gap: "8px" } });
  const lineInfo = new Map((o?.lineItems.nodes ?? []).map((l) => [l.id, l]));
  const inBox = (p) => lines.reduce((n, l) => n + (p.alloc[l.id] || 0), 0);
  const left = (l) => l.qty - s.parcels.reduce((n, p) => n + (p.alloc[l.id] || 0), 0);
  const changed = () => { reweigh(); drawParcels(); quote(); remember(); };

  /** Puts n of an item in box i and takes the difference out of the other boxes (or hands it back). */
  const setQty = (l, i, n) => {
    n = Math.max(0, Math.min(l.qty, Math.round(+n || 0)));
    if (weightsKnown) for (const p of s.parcels) p.auto = true; // contents changed, so recompute each box's weight
    const target = s.parcels[i];
    let diff = n - (target.alloc[l.id] || 0);
    target.alloc[l.id] = n;
    const others = s.parcels.filter((_, j) => j !== i);
    if (diff > 0) {
      // take from whichever boxes hold the most of it
      for (const p of [...others].sort((a, b) => (b.alloc[l.id] || 0) - (a.alloc[l.id] || 0))) {
        const take = Math.min(diff, p.alloc[l.id] || 0);
        p.alloc[l.id] = (p.alloc[l.id] || 0) - take;
        diff -= take;
        if (!diff) break;
      }
    } else if (diff < 0 && others.length) {
      // units taken out go to the next box so nothing is left unpacked
      const to = s.parcels[(i + 1) % s.parcels.length];
      to.alloc[l.id] = (to.alloc[l.id] || 0) - diff;
    }
    changed();
  };

  /** What the chosen service charges for box i (multi-box only). */
  const boxCostText = (i) => (split() && s.rate?.perBox?.length === s.parcels.length ? money(s.rate.perBox[i], s.rate.currency) : "");
  const drawBoxCosts = () => boxesEl.querySelectorAll(".box-cost").forEach((el) => (el.textContent = boxCostText(Number(el.dataset.box))));
  const drawBoxes = () => {
    mount(boxesEl, s.parcels.map((p, i) => {
      const presetSel = h("select", { class: "input", "aria-label": `Box ${i + 1} size` },
        h("option", { value: "" }, "Custom size"),
        presets.map((b) => h("option", { value: b.id, selected: String(b.id) === String(p.preset) }, b.name + (b.is_default ? " (default)" : ""))));
      presetSel.onchange = () => {
        const b = presets.find((x) => String(x.id) === presetSel.value);
        const old = presets.find((x) => String(x.id) === String(p.preset));
        p.preset = presetSel.value;
        if (b) {
          Object.assign(p, { length: b.length, width: b.width, height: b.height });
          if (p.auto) p.weight = autoWeight(p);
          else if (p.weight !== "" && !Number.isNaN(+p.weight)) p.weight = round1(Math.max(0.1, +p.weight - (old?.weight ?? 0) + (b.weight ?? 0)));
        }
        drawParcels();
        quote();
        remember();
      };
      const num = (key, label) => {
        const inp = h("input", { class: "input", type: "number", min: "0", step: key === "weight" ? "0.1" : "0.5", value: p[key], inputmode: "decimal" });
        inp.oninput = () => { p[key] = inp.value; if (key !== "weight") p.preset = ""; else p.auto = false; quote(); remember(); };
        return h("label", { class: "field" }, key === "weight" && p.auto ? h("span", { title: "Box + the items in it, from Shopify product weights" }, "Weight lb · auto") : label, inp);
      };
      const n = inBox(p);
      return h("div", { class: "pack-box" + (split() ? " multi" : "") },
        h("div", { class: "pack-box-head" },
          h("b", {}, split() ? `Box ${i + 1}` : "Box"),
          lines.length && split() ? (n ? h("span", { class: "small muted" }, `${n} item${n === 1 ? "" : "s"}`) : h("span", { class: "small neg" }, "Empty — move items in below")) : null,
          split() ? h("b", { class: "box-cost", "data-box": i }, boxCostText(i)) : null,
          split() ? h("button", { class: "btn ghost sm icon-only", style: { marginLeft: "auto" }, "aria-label": `Remove box ${i + 1}`, title: "Remove this box (its items go to another box)", onclick: () => removeBox(i) }, icon("x")) : null),
        presetSel,
        h("div", { class: "pack-dims" }, num("length", "L in"), num("width", "W in"), num("height", "H in"), num("weight", "Weight lb")));
    }),
    h("button", { class: "pack-add", onclick: addBox, title: "Too much for one box? Each box gets its own label and tracking number." }, icon("plus"), h("span", {}, "Add another box")));
  };

  /** Shipping part of the order: n of this item go now; the box contents follow. */
  const setShipQty = (l, n) => {
    l.qty = Math.max(0, Math.min(l.ordered, Math.round(+n || 0)));
    let total = s.parcels.reduce((t, p) => t + (p.alloc[l.id] || 0), 0);
    for (let i = s.parcels.length - 1; i >= 0 && total > l.qty; i--) {
      const take = Math.min(s.parcels[i].alloc[l.id] || 0, total - l.qty);
      s.parcels[i].alloc[l.id] -= take;
      total -= take;
    }
    if (total < l.qty) s.parcels[0].alloc[l.id] = (s.parcels[0].alloc[l.id] || 0) + (l.qty - total);
    // A box left with nothing in it isn't shipped
    const empty = s.parcels.map((p, i) => (lines.some((x) => p.alloc[x.id] > 0) ? -1 : i)).filter((i) => i >= 0);
    if (empty.length && empty.length < s.parcels.length) {
      for (const i of empty.reverse()) s.parcels.splice(i, 1);
      toast(empty.length === 1 ? "That box is empty now, so it's left out" : `${empty.length} empty boxes left out`);
    }
    if (weightsKnown) for (const p of s.parcels) p.auto = true;
    changed();
  };
  const togglePartial = () => {
    s.partialMode = !s.partialMode;
    if (!s.partialMode) for (const l of lines) if (l.qty !== l.ordered) setShipQty(l, l.ordered);
    drawParcels();
    drawBuyBar();
  };

  const drawItems = () => {
    const anyLeft = lines.some((l) => left(l) !== 0);
    const hasDraft = o && (drafts.has(o.id) || o.draft);
    mount(packHeadEl,
      savedEl,
      hasDraft ? h("button", { class: "btn sm ghost", title: "Forget the choices made here and go back to the suggested boxes", onclick: resetDraft }, "Reset") : null,
      totalWeightEl,
      split() && anyLeft ? h("span", { class: "badge warn" }, "Some items aren't in a box") : null,
      split() && lines.length ? h("button", { class: "btn sm", title: "Spread the items so each box weighs about the same", onclick: () => { splitEvenly(); changed(); } }, "Split evenly") : null,
      o && !o.pickup && !merge && lines.length ? h("button", { class: "btn sm" + (s.partialMode ? " primary" : ""), title: "Some items aren't in stock: ship what you have; the rest of the order goes on hold", onclick: togglePartial }, s.partialMode ? "Ship everything" : "Ship part of this order") : null);
    if (!lines.length) return mount(itemsEl);
    const meta = (l) => {
      const src = lineInfo.get(l.id);
      const each = src ? (src.discountedUnitPriceAfterAllDiscountsSet ? Number(src.discountedUnitPriceAfterAllDiscountsSet.shopMoney.amount) : null) : null;
      return { sub: [merge && src?.fromOrder ? `From ${src.fromOrder}` : null, src?.variantTitle, src?.sku].filter(Boolean).join(" · "), price: each !== null ? money(each * l.qty, cur) : null, title: src?.title ?? l.title };
    };
    const head = (l) => {
      const m = meta(l);
      return [
        l.image ? h("img", { src: l.image, alt: "" }) : h("div", { class: "ph" }),
        h("div", { class: "pack-item-text" }, h("div", { class: "op-item-title" }, m.title), m.sub ? h("div", { class: "small muted" }, m.sub) : null),
        h("div", { class: "qty" }, h("span", { class: l.qty > 1 ? "many" : null }, `× ${l.qty}`), m.price ? h("div", { class: "small" }, m.price) : null),
      ];
    };
    const shipNow = (l) => {
      const inp = h("input", { class: "input qty-in", type: "number", min: "0", max: String(l.ordered), value: l.qty, inputmode: "numeric", "aria-label": `${l.title} shipping now` });
      inp.onchange = () => setShipQty(l, inp.value);
      return h("label", { class: "ship-now" }, h("span", { class: "small muted" }, "Ship now"), inp, h("span", { class: "small muted" }, `of ${l.ordered}`),
        l.qty < l.ordered ? h("span", { class: "small neg" }, `${l.ordered - l.qty} held back`) : null);
    };
    if (s.partialMode) {
      const held = lines.filter((l) => l.qty < l.ordered);
      mount(itemsEl,
        h("div", { class: "notice info", style: { marginBottom: "10px" } }, held.length
          ? `Shipping part of the order. Shopify marks only these items fulfilled; the rest (${held.map((l) => `${l.ordered - l.qty} × ${l.title}`).join(", ")}) goes on hold until you release it.`
          : "Set how many of each item ship now. Whatever's held back stays on the order, on hold."),
        h("div", { class: "pack-rows" }, lines.map((l) => h("div", { class: "pack-row" + (l.qty === 0 ? " held" : "") },
          h("div", { class: "line" }, head({ ...l, qty: l.ordered })),
          h("div", { class: "pack-assign" }, shipNow(l),
            split() && l.qty > 0 ? h("div", { class: "pack-qtys" }, s.parcels.map((p, i) => {
              const inp = h("input", { class: "input qty-in", type: "number", min: "0", max: String(l.qty), value: p.alloc[l.id] || 0, inputmode: "numeric", "aria-label": `${l.title} in box ${i + 1}` });
              inp.onchange = () => setQty(l, i, inp.value);
              return h("label", {}, h("span", { class: "small muted" }, `Box ${i + 1}`), inp);
            })) : null)))));
      return;
    }
    if (!split()) {
      return mount(itemsEl, h("div", { class: "op-items" }, lines.map((l) => h("div", { class: "line" }, head(l)))));
    }
    mount(itemsEl, h("div", { class: "pack-rows" }, lines.map((l) => {
      const assign = l.qty === 1
        ? h("div", { class: "seg", role: "radiogroup", "aria-label": `Box for ${l.title}` }, s.parcels.map((p, i) =>
          h("button", { class: p.alloc[l.id] ? "on" : "", role: "radio", "aria-checked": !!p.alloc[l.id], onclick: () => setQty(l, i, 1) }, `Box ${i + 1}`)))
        : h("div", { class: "pack-qtys" }, s.parcels.map((p, i) => {
          const inp = h("input", { class: "input qty-in", type: "number", min: "0", max: String(l.qty), value: p.alloc[l.id] || 0, inputmode: "numeric", "aria-label": `${l.title} in box ${i + 1}` });
          inp.onchange = () => setQty(l, i, inp.value);
          return h("label", {}, h("span", { class: "small muted" }, `Box ${i + 1}`), inp);
        }));
      return h("div", { class: "pack-row" + (left(l) ? " short" : "") },
        h("div", { class: "line" }, head(l)),
        h("div", { class: "pack-assign" }, assign, left(l) ? h("span", { class: "small neg" }, `${left(l)} not in a box`) : null));
    })));
  };

  const drawParcels = () => {
    drawBoxes();
    drawItems();
  };
  const addBox = () => {
    const last = s.parcels.at(-1) ?? {};
    s.parcels.push({ preset: last.preset ?? "", length: last.length, width: last.width, height: last.height, weight: "", alloc: Object.fromEntries(lines.map((l) => [l.id, 0])), auto: weightsKnown });
    if (s.parcels.length === 2 && weightsKnown) s.parcels[0].auto = true;
    // The new box starts empty and the other boxes keep what's in them: move items in, or press "Split evenly"
    changed();
  };
  const removeBox = (i) => {
    const [gone] = s.parcels.splice(i, 1);
    const to = s.parcels[Math.max(0, i - 1)];
    for (const l of lines) to.alloc[l.id] = (to.alloc[l.id] || 0) + (gone.alloc[l.id] || 0); // its items go to the box before it
    changed();
  };
  /** Deal units out so each box gets about the same weight (heaviest units first). */
  const splitEvenly = () => {
    const units = lines.flatMap((l) => Array.from({ length: l.qty }, () => l)).sort((a, b) => (b.lb ?? 1) - (a.lb ?? 1));
    const load = s.parcels.map(() => 0);
    for (const p of s.parcels) for (const l of lines) p.alloc[l.id] = 0;
    for (const u of units) {
      const i = load.indexOf(Math.min(...load));
      s.parcels[i].alloc[u.id]++;
      load[i] += u.lb ?? 1;
    }
  };

  const sigSel = h("select", { class: "input" },
    [["", "No signature"], ["standard", "Signature required"], ["adult", "Adult signature required"]].map(([v, t]) => h("option", { value: v, selected: s.signature === v }, t)));
  sigSel.onchange = () => { s.signature = sigSel.value; quote(0); remember(); };

  const holdBtn = o && !merge ? h("button", { class: "btn sm" }, o.hold ? "Release hold" : "Hold") : null;
  if (holdBtn) holdBtn.onclick = busy(holdBtn, async () => {
    if (o.hold) {
      await api("/shipping/holds", { method: "POST", body: { hold: false, orders: [{ id: o.id, name: o.name }] } });
      toast("Released — back in Ready to ship");
    } else if (!(await holdDialog([o]))) return;
    queueApi?.reload();
    const { order } = await api(`/shipping/orders/${encodeURIComponent(o.id)}`);
    openOrderPage(order, opts);
  });

  // ---- Layout: summary + buy across the top, ship-to/service | packages, then items/customs; order details on the right
  const buyEl = h("div", { class: "card op-buy" });
  const amount = (set) => (set?.shopMoney ? Number(set.shopMoney.amount) : null);
  const cur = o?.totalPriceSet.shopMoney.currencyCode ?? "USD";
  const kv = (label, value) => (value === null || value === undefined || value === "" ? null : h("div", { class: "kv" }, h("span", {}, label), h("b", {}, value)));
  const totalWeightEl = h("span", { class: "small muted" });
  const drawTotalWeight = () => {
    const w = s.parcels.reduce((n, p) => n + (+p.weight || 0), 0);
    totalWeightEl.textContent = w > 0 ? `Total ${lbOz(w)}${split() ? ` · ${s.parcels.length} boxes` : ""}` : "";
  };
  const items = o?.lineItems.nodes ?? [];
  const labelsCard = o && !o.pickup && !merge ? orderLabelsCard(o) : null;
  const pickupEl = o?.pickup ? pickupCard(o, () => openOrderPage(queueApi?.find(o.id) ?? o, opts)) : null;
  if (o?.pickup) boxesEl.style.display = "none";
  const notices = [
    merge ? h("div", { class: "notice info" }, icon("box"), ` Shipping ${merge.names.length} orders together: ${merge.names.join(" + ")}. One label for everything below — each order is marked shipped in Shopify with the same tracking. Move items between boxes like any order.`) : null,
    o?.hold ? h("div", { class: "notice bad" }, `On hold${o.holdUntil ? ` until ${holdDate(o.holdUntil)} — it comes back to Ready to ship that day` : ""}: ${o.hold}`) : null,
    o?.hasLabel ? h("div", { class: "notice" }, "This order already has a label. Buying another one ships it again.") : null,
    plan?.rules?.matched?.length ? h("div", { class: "notice info" }, icon("spark"), " Rules applied: ", plan.rules.matched.join(" · ")) : null,
    plan?.source === "learned" ? h("div", { class: "notice" }, icon("spark"), " ",
      (plan.boxes?.length ?? 1) > 1 ? `Packed like last time these exact items shipped: ${plan.boxes.length} boxes, same split and weights.` : "Box and weight remembered from the last time these exact items shipped.") : null,
    plan?.source === "learned-similar" ? h("div", { class: "notice" }, icon("spark"), " Box remembered from an order with the same products in different quantities — check the weight.") : null,
  ].filter(Boolean);

  const shipTo = h("section", { class: "card op-card" },
    h("div", { class: "op-card-head" }, h("h3", {}, "Ship to"), o ? h("span", { class: "small muted" }, "Changes apply to this label only") : null),
    addrEl,
    h("div", { class: "stack" },
      h("div", { class: "grid3" }, field("Name", "name"), field("Company", "company"), field("Phone", "phone", { type: "tel" })),
      h("div", { class: "grid-street" }, field("Address", "address1"), field("Apt / suite", "address2")),
      h("div", { class: "grid-addr" }, field("City", "city"), field("State", "state", { maxlength: 2 }), field("ZIP", "zip"), field("Country", "country", { maxlength: 2 })),
      h("div", { class: "row", style: { justifyContent: "space-between" } },
        (() => {
          const r = h("input", { type: "checkbox", checked: s.to.residential });
          resBox = r;
          r.onchange = () => { s.to.residential = r.checked; resTouched = true; s.toEdited = true; quote(0); remember(); };
          return h("label", { class: "check" }, r, "Residential address");
        })(),
        h("label", { class: "field", style: { minWidth: "200px" } }, "Delivery signature", sigSel, sigWhy(plan)))));

  const packages = h("section", { class: "card op-card" },
    h("div", { class: "op-card-head" }, h("h3", {}, o && !o.manual ? `${o.pickup ? "Items" : "Items & boxes"} · ${o.itemCount} item${o.itemCount === 1 ? "" : "s"}` : "Packages"), packHeadEl),
    boxesEl,
    itemsEl);

  const service = h("section", { class: "card op-card" }, ratesEl);

  const noteCard = o?.note ? h("section", { class: "card op-card" }, h("h3", {}, "Order note"), h("p", { class: "op-note" }, o.note)) : null;

  const a = o?.shippingAddress || {};
  const aside = o?.manual ? h("aside", { class: "op-aside" },
    h("section", { class: "card op-card" },
      h("h3", {}, "Saved label"),
      h("p", { class: "small muted", style: { marginTop: 0 } }, "Made on the blank-label page — no Shopify order. Buy & print its label here; nothing is marked shipped in Shopify."),
      kv("Order", o.name),
      kv("Saved", fullTime(o.createdAt)),
      kv("Ship to", a.name || null),
      o.manualNote ? kv("Note", o.manualNote) : null,
      h("div", { class: "row", style: { marginTop: "12px", gap: "6px" } },
        holdBtn,
        h("button", { class: "btn sm danger", onclick: async () => {
          if (!confirm(`Delete ${o.name}? Nothing has been bought for it.`)) return;
          try {
            await api(`/shipping/manual-orders/${encodeURIComponent(o.id)}`, { method: "DELETE" });
            toast(`${o.name} deleted`);
            queueApi?.reload();
            closeOrderPage();
          } catch (e) { toast(e.message, true); }
        } }, icon("trash"), "Delete")))) : o ? h("aside", { class: "op-aside" },
    h("section", { class: "card op-card" },
      h("h3", {}, "Order summary"),
      kv("Order", o.name),
      kv("Placed", fullTime(o.createdAt)),
      kv("Customer", a.name || null),
      kv("Email", o.email ? h("span", { class: "email-kv" }, h("span", { class: "email-addr", title: o.email }, o.email)) : null),
      kv("Phone", o.phone || a.phone || null),
      kv("Payment", o.displayFinancialStatus ? o.displayFinancialStatus.replace(/_/g, " ").toLowerCase() : null),
      kv("Customer chose", o.requestedService || "—"),
      o.marketplace ? kv(`${o.marketplace} order`, o.marketplaceOrderId) : null,
      o.shipBy ? kv("Ship by", deadline(o.shipBy)) : null,
      o.deliverBy ? kv("Deliver by", deadline(o.deliverBy)) : null,
      o.tags?.length ? h("div", { class: "op-tags" }, o.tags.map((t) => h("span", { class: "badge plain" }, t))) : null,
      o.email ? h("button", { class: "btn sm email-customer", onclick: () => emailCustomer(o).catch((e) => toast(e.message, true)) }, icon("mail"), "Email customer") : null,
      h("div", { class: "row", style: { marginTop: "12px", gap: "6px" } },
        h("button", { class: "btn sm", onclick: () => openPackingSlips(merge ? merge.ids : [o.id], null, { merge: !!merge }), title: o.slipPrintedAt ? `Printed ${fullTime(o.slipPrintedAt)}` : null },
          "Packing slip", o.slipPrintedAt ? h("span", { class: "badge plain", style: { marginLeft: "4px" } }, icon("check"), "printed") : null),
        holdBtn,
        h("a", { class: "btn sm ghost", href: o.adminUrl, target: "_blank", rel: "noopener" }, "Shopify", icon("ext")))),
    h("section", { class: "card op-card" },
      h("h3", {}, "Payment summary"),
      kv("Products", amount(o.subtotalPriceSet) !== null ? money(amount(o.subtotalPriceSet) + (amount(o.totalDiscountsSet) ?? 0), cur) : null),
      amount(o.totalDiscountsSet) ? kv("Discounts", `−${money(amount(o.totalDiscountsSet), cur)}`) : null,
      kv("Shipping paid", money(paid, cur)),
      amount(o.totalTaxSet) !== null ? kv("Tax", money(amount(o.totalTaxSet), cur)) : null,
      h("div", { class: "kv total" }, h("span", {}, "Total"), h("b", {}, money(o.totalPriceSet.shopMoney.amount, cur))))) : null;

  mount(root,
    h("div", { class: "op-title" },
      h("div", { style: { minWidth: 0 } },
        h("h1", {}, o ? o.name : "New label",
          o?.marketplace ? h("span", { class: "badge plain" }, o.marketplace) : null,
          o?.shipBy ? shipByChip(o, false) : o?.priority ? h("span", { class: "badge warn plain" }, "Priority") : null,
          o?.international ? h("span", { class: "badge plain" }, `International · ${a.countryCodeV2}`) : null,
          o?.hasLabel ? h("span", { class: "badge good" }, "Label bought") : null,
          o?.pickup ? h("span", { class: "badge warn plain" }, "In-store pickup") : null),
        h("div", { class: "small muted" }, o ? [o.manual ? `Saved label · ${shortDate(o.createdAt)}${o.manualNote ? ` · ${o.manualNote}` : ""}` : `${shortDate(o.createdAt)} · ${o.itemCount} item${o.itemCount === 1 ? "" : "s"} · ${money(o.totalPriceSet.shopMoney.amount, cur)}`,
          o.requestedService ? [" · ", h("span", { class: "chose-chip", title: "Shipping option picked at checkout" }, icon("truck"), `${o.requestedService} · ${money(o.shippingPaid ?? 0, "USD")}`)] : null] : "Not linked to an order — for replacements, samples, etc."))),
    h("div", { class: "op-grid" + (aside ? "" : " solo") },
      h("div", { class: "op-main" },
        o?.pickup ? pickupEl : buyEl,
        notices.length ? h("div", { class: "stack" }, notices) : null,
        labelsCard,
        o?.pickup ? null : shipTo,
        noteCard,
        packages,
        o?.pickup ? null : service,
        o?.pickup ? null : customsEl),
      aside));

  // The bar at the top: chosen service, cost, margin and the buy button (Ctrl+P)
  function drawBuyBar() {
    if (s.bought) return;
    const fulfill = s.fulfillBox ??= h("input", { type: "checkbox", checked: !!o });
    const notify = s.notifyBox ??= h("input", { type: "checkbox", checked: true });
    const r = s.rate;
    const buy = h("button", { class: "btn primary op-buy-btn", disabled: !r },
      icon("printer"), r ? (partialActive() ? "Buy label for part of order" : split() ? `Buy ${s.parcels.length} labels & print` : "Buy & print label") : "Pick a service", r ? h("kbd", {}, navigator.platform?.startsWith("Mac") ? "⌘P" : "Ctrl+P") : null);
    buy.onclick = busy(buy, () => purchase(fulfill.checked, notify.checked));
    if (page) page.buy = () => (r && !buy.disabled ? buy.click() : toast(ready() ? "Pick a service first" : "Finish the address, box and weight first", true));
    const m = r && paid !== null ? paid - r.total : null;
    mount(buyEl,
      h("div", { class: "op-buy-main" },
        h("div", { class: "op-buy-stat" }, h("div", { class: "lbl" }, "Service"), h("b", {}, r ? r.serviceName : "—"),
          r?.days ? h("div", { class: "small muted" }, `Est. ${r.days} business day${r.days > 1 ? "s" : ""}`) : null),
        h("div", { class: "op-buy-stat" }, h("div", { class: "lbl" }, split() ? `Labels (${s.parcels.length})` : "Label"), h("b", {}, r ? money(r.total, r.currency) : "—"),
          r && split() && r.perBox?.length === s.parcels.length ? h("div", { class: "small muted" }, r.perBox.map((x) => money(x, r.currency)).join(" + ")) : null),
        paid !== null ? h("div", { class: "op-buy-stat" }, h("div", { class: "lbl" }, "Customer paid"), h("b", {}, money(paid, "USD")),
          o?.requestedService ? h("div", { class: "small muted", title: "The shipping option they picked at checkout" }, o.requestedService) : null) : null,
        m !== null ? h("div", { class: "op-buy-stat" }, h("div", { class: "lbl" }, "Margin"), h("b", { class: "margin " + (m >= 0 ? "pos" : "neg") }, marginText(m))) : null,
        buy),
      h("div", { class: "op-buy-opts" },
        o && !o.manual ? h("label", { class: "check" }, fulfill, "Mark fulfilled in Shopify") : null,
        o && !o.manual ? h("label", { class: "check" }, notify, "Email the customer their tracking") : null,
        o ? null : saveAsOrder(),
        merge ? saveMergeForLater() : null,
        h("span", { class: "small muted", style: { marginLeft: "auto" } }, printSettings().labels === "zebra" ? "Prints to your Zebra printer" : "Opens the 4×6 label to print")));
  }

  /** Orders shipping together: keep the group and its boxes to buy the label later (e.g. at the computer with the printer). */
  function saveMergeForLater() {
    const btn = h("button", { class: "btn", title: "Nothing is bought now. The group and its boxes wait in Shipping → To ship; open it there to buy & print." }, icon("check"), "Save for later");
    btn.onclick = busy(btn, async () => {
      clearTimeout(saveTimer);
      await api(`/shipping/drafts/${encodeURIComponent(draftId)}`, { method: "PUT", body: draftNow() });
      await api("/shipping/merge/save", { method: "POST", body: { ids: merge.ids } });
      s.bought = true; // nothing more to do on this page
      toast(`Saved — ${merge.names.join(" + ")} wait in To ship, ready to buy`);
      queueApi?.reload();
      closeOrderPage();
    });
    return btn;
  }

  /** Blank label: keep it as an order in To ship, to buy and print later (e.g. at the computer with the label printer). */
  function saveAsOrder() {
    const note = s.noteInput ??= h("input", { class: "input", placeholder: "Note (optional)", maxlength: 200, "aria-label": "Note for this order", style: { width: "180px" } });
    const btn = h("button", { class: "btn", title: "Nothing is bought now. It waits in Shipping → To ship; open it there to buy & print the label." }, icon("plus"), "Save as order");
    btn.onclick = busy(btn, async () => {
      if (!s.to?.name?.trim() || !s.to?.address1?.trim() || !s.to?.zip?.trim()) { toast("Fill in the ship-to name and address first", true); return; }
      const r = await api("/shipping/manual-orders", { method: "POST", body: { draft: { ...draftNow(), to: s.to }, note: note.value } });
      s.bought = true; // nothing more to do on this page
      toast(`Saved as ${r.name} — it's in Shipping → To ship`);
      queueApi?.reload();
      closeOrderPage();
    });
    return h("span", { class: "row", style: { gap: "6px" } }, note, btn);
  }

  async function purchase(fulfill, notify) {
    if (!s.rate) return;
    if (isIntl() && customsProblems().length) { toast(customsProblems()[0], true); customsEl.scrollIntoView({ behavior: "smooth" }); return; }
    if (isIntl() && !s.to.phone?.trim()) { toast("Add the customer's phone number — carriers need it for international shipments", true); inputs.phone?.focus(); return; }
    if (s.addr?.status === "invalid" && !confirm("The carrier couldn't find this address. Buy the label anyway?")) return;
    if (s.addr?.status === "corrected" && !confirm("There's a suggested correction for this address you haven't used. Buy with the address as typed?")) return;
    if (lines.length && lines.every((l) => l.qty === 0)) { toast("Nothing is set to ship now", true); return; }
    if (split() && lines.some((l) => l.qty !== s.parcels.reduce((n, p) => n + (p.alloc[l.id] || 0), 0))
      && !confirm("Some items aren't assigned to a box. Buy the labels anyway?")) return;
    const emptyBoxes = split() && lines.length ? s.parcels.map((p, i) => (inBox(p) ? null : i + 1)).filter(Boolean) : [];
    if (emptyBoxes.length && !confirm(`${emptyBoxes.length === 1 ? `Box ${emptyBoxes[0]} has` : `Boxes ${emptyBoxes.join(", ")} have`} nothing in it. Buy a label for ${emptyBoxes.length === 1 ? "it" : "them"} anyway?`)) return;
    const win = reserveWindow();
    try {
      const r = await api("/shipping/labels", {
        method: "POST",
        body: {
          orderId: o?.id, ticketId: opts.ticketId ? Number(opts.ticketId) : undefined, to: s.to, parcels: s.parcels.map(cleanParcel),
          presetId: s.parcels.length === 1 && s.parcels[0].preset ? Number(s.parcels[0].preset) : undefined,
          serviceCode: s.rate.serviceCode, serviceName: s.rate.serviceName, listTotal: s.rate.listTotal, perBox: s.rate.perBox,
          labelFormat: labelFormat(), fulfill, notifyCustomer: notify, signature: s.signature || undefined, batchId: newBatchId(),
          partial: partialActive() ? lines.map((l) => ({ id: l.id, qty: l.qty })) : undefined,
          mergeIds: merge ? merge.ids.filter((id) => id !== o.id) : undefined,
          customs: isIntl() ? s.customs : undefined,
        },
      });
      await printLabels({ ids: [r.id] }, win).catch((e) => toast(e.message, true));
      clearTimeout(saveTimer);
      if (o) drafts.delete(draftId);
      showPurchased(r);
      if (o) o.hasLabel = true;
      labelsCard?.reload();
      queueApi?.reload();
    } catch (e) {
      win?.close();
      if (/ship-from \(return\) address needs a phone/.test(e.message)) {
        mount(ratesEl, shipFromPhoneFix(e.message, () => { drawRates(); toast("Saved — buy the label again"); }));
        ratesEl.scrollIntoView({ behavior: "smooth", block: "center" });
        return;
      }
      throw e;
    }
  }

  function drawRates() {
    drawTotalWeight();
    drawBuyBar();
    drawBoxCosts();
    if (!s.rates.length) {
      return mount(ratesEl, h("div", { class: "op-card-head" }, h("h3", {}, "Service")), ready() ? null : h("div", { class: "notice" },
        s.parcels.some((p) => !(+p.weight > 0)) ? "Enter the weight to see rates and your margin." : isIntl() && !s.customs ? "Fill in customs to see rates." : "Finish the address and box size to see rates."));
    }
    const cheapest = Math.min(...s.rates.map((r) => r.total));
    const timed = s.rates.filter((r) => r.days);
    const fastestDays = timed.length ? Math.min(...timed.map((r) => r.days)) : null;
    const best = paid !== null ? Math.max(...s.rates.map((r) => paid - r.total)) : null;
    mount(ratesEl,
      h("div", { class: "op-card-head" },
        h("h3", {}, "Service", split() ? h("span", { class: "small muted", style: { fontWeight: 500 } }, ` · ${s.parcels.length} boxes, one shipment`) : null),
        h("div", { class: "row", style: { gap: "8px" } },
          paid !== null ? h("span", { class: "small muted" }, `Margin = ${money(paid, "USD")} paid − label`) : null,
          h("button", { class: "btn sm ghost icon-only", title: "Refresh rates", "aria-label": "Refresh rates", onclick: () => quote(0) }, icon("refresh")))),
      s.signature && s.redoCompare ? (() => {
        const save = redoSaving({ total: cheapest }, s.redoCompare);
        return h("div", { class: "notice redo-compare" + (save >= REDO_SAVE_MIN ? " info" : ""), style: { marginBottom: "10px" } },
          h("b", {}, `Redo with signature: ~${money(redoWithSig(s.redoCompare), "USD")}`), ` for ${s.redoCompare.serviceName.replace(/ · Redo$/, "")} (${money(s.redoCompare.total, "USD")} + about ${money(REDO_SIGNATURE_FEE, "USD")} for the signature on Redo's site) — `,
          save >= REDO_SAVE_MIN
            ? [`${money(save, "USD")} less than the cheapest here. To keep the signature, buy this label on `, h("a", { href: REDO_SITE, target: "_blank", rel: "noopener" }, "Redo's site"), " and add it there."]
            : save > 0 ? `only ${money(save, "USD")} less — buying here keeps the signature.` : "no cheaper than buying here.");
      })() : null,
      h("div", { class: "rates", role: "radiogroup" }, s.rates.map((r) => {
        const margin = paid !== null ? paid - r.total : null;
        return h("div", {
          class: "rate" + (s.rate === r ? " sel" : ""), role: "radio", tabindex: 0, "aria-checked": s.rate === r,
          onclick: () => { s.rate = r; drawRates(); remember(); },
          onkeydown: (e) => { if (e.key === " " || e.key === "Enter") { e.preventDefault(); s.rate = r; drawRates(); remember(); } },
        },
          h("span", { class: "radio" }),
          carrierMark(r),
          h("div", { style: { minWidth: 0 } },
            h("div", { style: { fontWeight: 700 } }, r.serviceName.replace(/ · Redo$/, ""), r.source ? viaChip(r.source) : null),
            h("div", { class: "row", style: { gap: "6px", marginTop: "2px" } },
              h("span", { class: "small muted" }, r.days ? `Est. ${r.days} business day${r.days > 1 ? "s" : ""}` : "Transit time varies"),
              r.total === cheapest ? h("span", { class: "badge plain" }, "Cheapest") : null,
              fastestDays !== null && r.days === fastestDays ? h("span", { class: "badge plain" }, "Fastest") : null,
              o?.requestedService && sameService(o.requestedService, r.serviceName) ? h("span", { class: "badge plain" }, "Customer's choice") : null,
              plan?.service && (plan.service === r.serviceCode || r.alt?.includes(plan.service)) ? h("span", { class: "badge plain" }, "By rule") : null),
            r.note ? h("div", { class: "small muted", style: { marginTop: "2px" } }, r.note) : null,
            r.others?.length ? h("div", { class: "small muted", style: { marginTop: "2px" } }, "Also ", r.others.map((x, i) => [i ? " · " : "", `${VIA[x.source]?.label ?? x.source} ${money(x.total, r.currency)}`])) : null,
            split() && r.perBox?.length === s.parcels.length ? h("div", { class: "small muted per-box" }, r.perBox.map((x, i) => `Box ${i + 1} ${money(x, r.currency)}`).join(" · ")) : null),
          h("div", { class: "price-col" },
            h("div", { class: "price" }, money(r.total, r.currency), r.listTotal > r.total ? h("span", { class: "list" }, money(r.listTotal, r.currency)) : null),
            margin !== null ? h("div", { class: "margin " + (margin >= 0 ? "pos" : "neg"), title: margin === best ? "Best margin" : null }, `${marginText(margin)} margin`) : null));
      })));
  }

  function showPurchased(r) {
    s.bought = true;
    if (page) page.buy = () => printLabels({ ids: [r.id] }).catch((e) => toast(e.message, true));
    const nextUp = (() => {
      const list = opts.list ?? [];
      const i = o ? list.findIndex((x) => x.id === o.id) : -1;
      return i >= 0 ? list.slice(i + 1).find((x) => !x.hasLabel && !(queueApi?.find(x.id)?.hasLabel)) : null;
    })();
    buyEl.classList.add("done");
    mount(buyEl, h("div", { class: "success-card fade-in" },
      h("h2", {}, split() ? `${s.parcels.length} labels bought` : "Label bought"),
      partialActive() ? h("div", { class: "notice", style: { margin: "6px 0 10px", color: "var(--text)" } }, `Partial shipment. The rest of ${o?.name ?? "the order"} (${lines.filter((l) => l.qty < l.ordered).map((l) => `${l.ordered - l.qty} × ${l.title}`).join(", ")}) is on hold — release it from On hold when it's ready to ship.`) : null,
      h("p", { style: { margin: "4px 0 12px", opacity: 0.85 } }, `${s.rate.serviceName} · ${money(r.cost, r.currency)}${o ? ` · ${o.name}` : ""}${paid !== null ? ` · margin ${marginText(paid - r.cost)}` : ""}`),
      r.trackingNumbers.map((n, i) => h("div", { class: "tn" }, split() ? h("span", { class: "small", style: { opacity: 0.8, marginRight: "8px" } }, `Box ${i + 1}`) : null,
        h("a", { href: trackHref(n, r.carrier), target: "_blank", rel: "noopener" }, n),
        r.perBox?.[i] !== undefined ? h("span", { class: "small", style: { opacity: 0.85, marginLeft: "10px", fontFamily: "var(--ui)" } }, money(r.perBox[i], r.currency)) : null)),
      r.fulfillError ? h("div", { class: "notice bad", style: { marginTop: "12px" } }, `The label is fine, but marking the order fulfilled in Shopify failed: ${r.fulfillError}`) : null,
      r.forms ? h("div", { class: "notice", style: { marginTop: "12px" } }, `Customs paperwork: print ${r.forms > 1 ? "these" : "this"} and put 3 copies in a clear pouch on the box (skip if UPS Paperless Invoice is on for your account).`,
        h("div", { class: "row", style: { marginTop: "8px" } }, Array.from({ length: r.forms }, (_, n) => h("a", { class: "btn sm", href: `/api/shipping/labels/${r.id}/forms/${n}`, target: "_blank", rel: "noopener" }, icon("printer"), r.forms > 1 ? `Customs form ${n + 1}` : "Print customs form")))) : null,
      h("div", { class: "row", style: { marginTop: "16px" } },
        nextUp ? h("button", { class: "btn primary", onclick: () => openOrderPage(queueApi?.find(nextUp.id) ?? nextUp, { list: opts.list }) }, "Next order", h("span", { style: { opacity: 0.75 } }, nextUp.name), icon("down")) : null,
        h("button", { class: nextUp ? "btn" : "btn primary", onclick: () => printLabels({ ids: [r.id] }).catch((e) => toast(e.message, true)) }, icon("printer"), split() ? "Print labels again" : "Print again"),
        isIntl() ? h("button", { class: "btn", onclick: () => openCommercialInvoice({ shipmentId: r.id }).catch((e) => toast(e.message, true)) }, icon("printer"), "Commercial invoice") : null,
        merge ? h("button", { class: "btn", onclick: () => openPackingSlips(merge.ids, null, { merge: true }) }, "Packing slip") : (split() || partialActive()) && o ? h("button", { class: "btn", onclick: () => openPackingSlips([o.id], null, { shipment: r.id }) }, split() ? "Packing slips (one per box)" : "Packing slip for this box") : null,
        opts.ticketId ? h("a", { class: "btn", href: `/tickets/${opts.ticketId}`, "data-link": "", onclick: () => closeOrderPage(true) }, "Back to ticket") : null,
        (() => {
          const b = h("button", { class: "btn ghost", title: "Cancel this label so you're not charged" }, "Void label");
          b.onclick = busy(b, async () => {
            if (!(await voidLabelFlow({ id: r.id, carrier: r.carrier, easypost: String(r.shipmentId ?? "").startsWith("ep:"), redo: String(r.shipmentId ?? "").startsWith("redo:"), order_name: o?.name, fulfilled: !!o && !r.fulfillError }))) return;
            if (o) o.hasLabel = false;
            labelsCard?.reload();
            openOrderPage(o ? queueApi?.find(o.id) ?? o : null, opts);
          });
          return b;
        })(),
        h("button", { class: "btn", onclick: () => closeOrderPage() }, "Done"))));
    buyEl.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }

  drawParcels();
  if (opts.shipQty && o) {
    s.partialMode = true;
    for (const l of lines) if (opts.shipQty[l.id] !== undefined && opts.shipQty[l.id] < l.ordered) setShipQty(l, opts.shipQty[l.id]);
    drawParcels();
  }
  if (o?.pickup) {
    if (page) page.buy = () => pickupEl.querySelector(".btn.primary")?.click();
    return;
  }
  drawRates();
  quote(0);
  verifySoon(0);
  if (isIntl()) loadCustoms();
}

const sameService = (chosen, service) => {
  const a = chosen.toLowerCase();
  service = service.replace(/ · EasyPost$/, "");
  // Other carriers (FedEx, OnTrac…) only match a checkout option that names them
  const other = service.match(/^(fedex|ontrac|dhl|amazon)/i);
  if (other || /fedex|ontrac|dhl|amazon/.test(a)) {
    if (!other || !a.includes(other[1].toLowerCase())) return false;
    const rest = service.toLowerCase().replace(/^(fedex|ontrac|dhl ecommerce|dhl express|amazon shipping)\s*/, "");
    return !rest || a.includes(rest) || (/ground|home/.test(rest) && /ground|standard|home/.test(a));
  }
  // A checkout option only means USPS when it says so; generic names ("Standard") mean UPS, your default carrier
  if (/^usps/i.test(service) !== /usps|postal|ground advantage|priority mail/.test(a)) return false;
  if (/^usps/i.test(service)) return a.includes(service.toLowerCase().replace(/^usps\s+/, "").replace(" mail", ""));
  const b = service.toLowerCase().replace(/^ups\s+/, "");
  return a.includes(b) || (b.includes("ground") && /ground|standard/.test(a)) || (b.includes("2nd day") && /2.?day|two.?day|express/.test(a)) || (b.includes("next day") && /next.?day|overnight/.test(a));
};

// ---------------------------------------------------------------- Batches

// ---------------------------------------------------------------- All orders (shipped or not)

const HISTORY_FILTERS = [["all", "All"], ["to_ship", "To ship"], ["shipped", "Shipped"], ["cancelled", "Cancelled"]];
const STATUS_TONE = { delivered: "good", shipped: "good plain", partial: "warn", unshipped: "warn plain", cancelled: "bad plain" };

function renderHistory(root, params) {
  const st = { filter: params.get("filter") || "all", q: params.get("q") || "", orders: [], next: null, seq: 0 };
  const chips = h("div", { class: "view-chips", role: "tablist" });
  const search = h("input", { class: "input", type: "search", placeholder: "Order #, email or name", "aria-label": "Search all orders", value: st.q });
  const tableWrap = h("div", { class: "card table-card" }, skeletonRows(6));
  const more = h("div", { class: "row", style: { justifyContent: "center", marginTop: "12px" } });
  mount(root, h("div", { class: "row", style: { marginBottom: "12px", alignItems: "flex-start" } }, chips,
    h("div", { class: "search", style: { minWidth: "260px", marginLeft: "auto" } }, icon("search"), search)), tableWrap, more);

  const url = () => {
    const p = new URLSearchParams();
    if (st.filter !== "all") p.set("filter", st.filter);
    if (st.q) p.set("q", st.q);
    return p;
  };
  async function load(append = false) {
    const seq = ++st.seq;
    const p = url();
    history.replaceState(null, "", `/shipping/all${p.size ? `?${p}` : ""}`);
    if (append && st.next) p.set("after", st.next);
    if (!append) mount(tableWrap, skeletonRows(6));
    try {
      const r = await api(`/shipping/history?${p}`);
      if (seq !== st.seq) return;
      st.orders = append ? [...st.orders, ...r.orders] : r.orders;
      st.next = r.next;
      draw();
    } catch (e) {
      if (seq === st.seq) mount(tableWrap, h("div", { class: "empty" }, h("h2", {}, "Couldn't load orders"), h("p", {}, e.message)));
    }
  }

  const open = async (o) => {
    if (o.status.key !== "unshipped" && o.status.key !== "partial") return orderDetails(o);
    try {
      const { order } = await api(`/shipping/orders/${encodeURIComponent(o.id)}`);
      openOrderPage(order, { list: [] });
    } catch (e) { toast(e.message, true); }
  };

  function drawChips() {
    mount(chips, HISTORY_FILTERS.map(([id, label]) => h("button", {
      class: "view-chip" + (st.filter === id ? " active" : ""), role: "tab", "aria-selected": st.filter === id,
      onclick: () => { st.filter = id; drawChips(); load(); },
    }, label)));
  }
  function draw() {
    if (!st.orders.length) {
      mount(tableWrap, h("div", { class: "empty" }, h("h2", {}, st.q ? "No matching orders" : "No orders here"),
        h("p", {}, st.q ? "Try the order number (e.g. 68762), the customer's email or their name." : "Try another filter.")));
      mount(more);
      return;
    }
    mount(tableWrap, h("div", { class: "tbl-wrap" }, h("table", { class: "tbl history" },
      h("thead", {}, h("tr", {}, ["Order", "Customer", "Items", "Total", "Payment", "Status", "Tracking", "Label"].map((x) => h("th", { class: x === "Total" || x === "Items" ? "num" : null }, x)))),
      h("tbody", {}, st.orders.map((o) => h("tr", { class: "click", tabindex: 0, onclick: () => open(o), onkeydown: (e) => { if (e.key === "Enter") open(o); } },
        h("td", { class: "nowrap" }, h("b", {}, o.name), h("div", { class: "small muted", title: fullTime(o.createdAt) }, shortDate(o.createdAt))),
        h("td", {}, h("div", {}, o.customer || "—"), o.place ? h("div", { class: "small muted" }, o.place) : null),
        h("td", { class: "num" }, o.items),
        h("td", { class: "num nowrap" }, money(o.total, o.currency)),
        h("td", { class: "small" }, o.payment || "—"),
        h("td", {}, h("span", { class: `badge ${STATUS_TONE[o.status.key] ?? "plain"}` }, o.status.label)),
        h("td", { class: "small" }, o.tracking.length ? o.tracking.map((t) => h("div", { class: "nowrap" },
          t.url ? h("a", { href: t.url, target: "_blank", rel: "noopener", onclick: (e) => e.stopPropagation() }, `${t.company ? `${t.company} ` : ""}${t.number}`) : `${t.company ?? ""} ${t.number}`)) : h("span", { class: "muted" }, "—")),
        h("td", { class: "small" }, o.label
          ? [h("div", {}, o.label.service, o.label.cost != null ? h("span", { class: "muted" }, ` · ${money(o.label.cost, "USD")}`) : null),
             h("div", { class: "muted" }, o.label.shippedWith ? `Shipped with ${o.label.shippedWith}` : [o.label.by, shortDate(o.label.createdAt)].filter(Boolean).join(" · "))]
          : h("span", { class: "muted" }, o.tracking.length ? "Bought elsewhere" : "—")),
      ))))));
    const btn = h("button", { class: "btn" }, "Load more");
    btn.onclick = busy(btn, () => load(true));
    mount(more, st.next ? btn : h("span", { class: "small muted" }, `${st.orders.length} order${st.orders.length === 1 ? "" : "s"}`));
  }
  let t;
  search.addEventListener("input", () => {
    clearTimeout(t);
    t = setTimeout(() => { st.q = search.value.trim(); load(); }, 300);
  });
  drawChips();
  load();
}

/** A shipped or cancelled order, read-only: what was in it, each shipment's tracking, and labels bought here. */
function orderDetails(o) {
  const thumb = (src) => (src ? h("img", { class: "od-img", src, alt: "", loading: "lazy" }) : h("span", { class: "od-img" }));
  const body = h("div", { class: "stack od" },
    h("div", { class: "row", style: { gap: "8px" } },
      h("span", { class: `badge ${STATUS_TONE[o.status.key] ?? "plain"}` }, o.status.label),
      h("span", { class: "small muted" }, `Placed ${fullTime(o.createdAt)} · ${money(o.total, o.currency)} · ${o.payment || "—"}`)),
    h("div", { class: "od-who" },
      h("b", {}, o.customer || "—"),
      o.email ? h("div", { class: "small muted" }, o.email) : null,
      o.place ? h("div", { class: "small muted" }, o.place) : null),
    h("div", {}, h("h3", { class: "merge-h" }, `Items · ${o.items}`),
      h("div", { class: "od-lines" }, o.lines.map((l) => h("div", { class: "od-line" }, thumb(l.image),
        h("div", { style: { minWidth: 0 } }, h("div", {}, l.title), l.variant ? h("div", { class: "small muted" }, l.variant) : null),
        h("b", { class: "nowrap" }, `× ${l.qty}`))))),
    o.shipments.length ? h("div", {}, h("h3", { class: "merge-h" }, o.shipments.length > 1 ? `${o.shipments.length} shipments` : "Shipment"),
      h("div", { class: "od-lines" }, o.shipments.map((f) => h("div", { class: "od-line" },
        h("span", { class: "od-ico" }, icon("truck")),
        h("div", { style: { minWidth: 0 } },
          h("div", {}, f.status || "Shipped", h("span", { class: "small muted" }, ` · ${shortDate(f.at)}`)),
          f.tracking.length ? h("div", { class: "small" }, f.tracking.map((t, i) => [i ? ", " : "",
            t.url ? h("a", { href: t.url, target: "_blank", rel: "noopener" }, `${t.company ? `${t.company} ` : ""}${t.number}`) : `${t.company ?? ""} ${t.number}`])) : h("div", { class: "small muted" }, "No tracking"))))))
      : null,
    o.label?.shippedWith ? h("div", { class: "notice" }, `Shipped in one box with ${o.label.shippedWith} — that order holds the label.`) : null,
    orderLabelsCard({ id: o.id }),
    h("div", { class: "row", style: { justifyContent: "flex-end" } },
      o.adminUrl ? h("a", { class: "btn", href: o.adminUrl, target: "_blank", rel: "noopener" }, "Open in Shopify", icon("ext")) : null));
  modal(o.name, body, { width: 640 });
}

/** Rate calculator: ZIP to ZIP, a weight and a box — every carrier's price, nothing bought. */
async function renderRateCalc(root) {
  const inp = (attrs) => h("input", { class: "input", ...attrs });
  const fromZip = inp({ inputmode: "numeric", maxlength: 5, placeholder: "Ship-from ZIP", "aria-label": "From ZIP" });
  const toZip = inp({ inputmode: "numeric", maxlength: 5, placeholder: "e.g. 90210", "aria-label": "To ZIP" });
  const lb = inp({ type: "number", min: 0, step: "0.1", inputmode: "decimal", placeholder: "lb", "aria-label": "Pounds", style: { width: "90px" } });
  const oz = inp({ type: "number", min: 0, max: 15.9, step: "0.1", inputmode: "decimal", placeholder: "oz", "aria-label": "Ounces", style: { width: "80px" } });
  const dim = (label) => inp({ type: "number", min: 1, step: "0.5", inputmode: "decimal", placeholder: label, "aria-label": label, style: { width: "80px" } });
  const L = dim("L"), W = dim("W"), H = dim("H");
  const box = h("select", { class: "input", "aria-label": "Box" }, h("option", { value: "" }, "Custom size"));
  const resi = h("input", { type: "checkbox", checked: true });
  const sig = h("select", { class: "input", "aria-label": "Signature" }, h("option", { value: "" }, "No signature"), h("option", { value: "standard" }, "Signature required"), h("option", { value: "adult" }, "Adult signature"));
  const go = h("button", { class: "btn primary", type: "submit" }, "Get rates");
  const out = h("div", { style: { marginTop: "16px" } });
  const field = (label, ...el) => h("label", { class: "field" }, label, h("div", { class: "row", style: { gap: "6px" } }, ...el));
  mount(root, h("section", { class: "card" },
    h("h2", {}, "Rate calculator"),
    h("p", { class: "small muted", style: { marginTop: 0 } }, "Quote a package from one ZIP to another. Prices are what you'd pay on each connection — nothing is bought."),
    h("form", { class: "stack", style: { gap: "12px" }, onsubmit: (e) => { e.preventDefault(); quote(); } },
      h("div", { class: "row", style: { gap: "12px", flexWrap: "wrap", alignItems: "flex-end" } },
        field("From ZIP", fromZip), field("To ZIP", toZip), field("Weight", lb, oz)),
      h("div", { class: "row", style: { gap: "12px", flexWrap: "wrap", alignItems: "flex-end" } },
        field("Box", box), field("Size (in)", L, W, H), field("Signature", sig),
        h("label", { class: "check", style: { marginBottom: "8px" } }, resi, " Residential")),
      h("div", {}, go)),
    out));
  const setBox = (p) => { if (p) { L.value = p.length; W.value = p.width; H.value = p.height; } };
  let presets = [];
  Promise.all([api("/shipping/presets").catch(() => ({ presets: [] })), api("/shipping/status").catch(() => ({}))]).then(([pr, st]) => {
    presets = pr.presets ?? [];
    for (const p of presets) box.append(h("option", { value: p.id }, `${p.name} · ${p.length}×${p.width}×${p.height}`));
    const def = presets.find((p) => p.is_default) ?? presets[0];
    if (def) { box.value = def.id; setBox(def); }
    if (st.fromZip) fromZip.placeholder = st.fromZip;
  });
  box.onchange = () => setBox(presets.find((p) => String(p.id) === box.value));
  for (const el of [L, W, H]) el.oninput = () => { box.value = ""; };
  toZip.focus();

  async function quote() {
    const weight = (+lb.value || 0) + (+oz.value || 0) / 16;
    if (!/^\d{5}$/.test(toZip.value.trim())) return toast("Enter the 5-digit ZIP it's going to", true);
    if (!(weight > 0)) return toast("Enter the weight", true);
    if (!(+L.value > 0 && +W.value > 0 && +H.value > 0)) return toast("Pick a box or enter its size", true);
    const preset = presets.find((p) => String(p.id) === box.value);
    // A chosen box's own weight counts too
    const parcel = { length: +L.value, width: +W.value, height: +H.value, weight: Math.round((weight + (preset?.weight ?? 0)) * 100) / 100, ...(preset ? { presetId: preset.id, box: preset.name } : {}) };
    mount(out, h("div", { class: "row small muted" }, spinner(), "Getting rates…"));
    go.disabled = true;
    try {
      const r = await api("/shipping/rates", { method: "POST", body: { parcels: [parcel], signature: sig.value || null, quick: { fromZip: fromZip.value.trim() || undefined, toZip: toZip.value.trim(), residential: resi.checked } } });
      const rates = [...(r.rates ?? [])].sort((a, b) => a.total - b.total);
      if (!rates.length) return mount(out, h("p", { class: "muted" }, "No rates came back for that — check the ZIPs and size."));
      const cheapest = rates[0].total;
      const fastest = Math.min(...rates.map((x) => x.days ?? 99));
      mount(out,
        h("p", { class: "small muted" }, `${fromZip.value.trim() || fromZip.placeholder || "Ship-from"} → ${toZip.value.trim()} · ${parcel.weight} lb${preset ? ` incl. the box` : ""} · ${parcel.length}×${parcel.width}×${parcel.height} in`),
        h("div", { class: "rates" }, rates.map((x) => h("div", { class: "rate", style: { cursor: "default" } },
          carrierMark(x),
          h("div", { style: { minWidth: 0 } },
            h("div", { style: { fontWeight: 700 } }, x.serviceName.replace(/ · Redo$/, ""), x.source ? viaChip(x.source) : null),
            h("div", { class: "row", style: { gap: "6px", marginTop: "2px" } },
              h("span", { class: "small muted" }, x.days ? `Est. ${x.days} business day${x.days > 1 ? "s" : ""}` : "Transit time varies"),
              x.total === cheapest ? h("span", { class: "badge plain" }, "Cheapest") : null,
              x.days && x.days === fastest ? h("span", { class: "badge plain" }, "Fastest") : null),
            x.others?.length ? h("div", { class: "small muted", style: { marginTop: "2px" } }, "Also ", x.others.map((y, i) => [i ? " · " : "", `${VIA[y.source]?.label ?? y.source} ${money(y.total, x.currency)}`])) : null),
          h("div", { class: "price-col" }, h("div", { class: "price" }, money(x.total, x.currency), x.listTotal > x.total ? h("span", { class: "list" }, money(x.listTotal, x.currency)) : null))))));
    } catch (e) {
      mount(out, h("div", { class: "notice bad" }, e.message));
    } finally {
      go.disabled = false;
    }
  }
}

async function renderBatches(root) {
  const importEl = h("div");
  const listEl = h("div");
  mount(root, importEl, listEl);
  renderBatchList(listEl, importEl);
}

const num = (v) => {
  const t = String(v ?? "").replace(/[$,\s]/g, "");
  if (!t || t === "-") return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
};

/** Redo export rows (one per box) → orders with their boxes. */
function redoOrders(rows) {
  const by = new Map();
  for (const r of rows) {
    const name = (r["order"] ?? "").trim();
    if (!name) continue;
    if (!by.has(name)) by.set(name, { order: name, customer: r["customer"] ?? "", orderDate: r["order date"] ?? "", boxes: [] });
    by.get(name).boxes.push({
      tracking: (r["tracking number"] ?? "").trim(), status: r["delivery status"] ?? "", shipped: r["shipped date"] ?? "",
      selection: r["shipping selection"] ?? "", rate: num(r["rate"]), paid: num(r["shipping paid by customer"]), margin: num(r["shipping margin"]),
    });
  }
  return [...by.values()];
}

function importCard(el, imported, reload) {
  const go = h("button", { class: "btn" }, icon("download"), "Import Redo shipping export (CSV)");
  go.onclick = async () => {
    const i = h("input", { type: "file", accept: ".csv,text/csv", hidden: true });
    document.body.append(i);
    i.onchange = async () => {
      const file = i.files[0];
      i.remove();
      if (!file) return;
      const rows = parseCsv(await file.text());
      if (!rows.length || !("tracking number" in rows[0]) || !("rate" in rows[0])) return toast("That doesn't look like a Redo shipping export (needs Order, Tracking number and Rate columns)", true);
      const orders = redoOrders(rows);
      const year = new Date().getFullYear();
      const thisYear = orders.filter((o) => o.boxes.some((b) => b.shipped.endsWith(String(year))) || (!o.boxes.some((b) => b.shipped) && o.orderDate.endsWith(String(year))));
      if (!confirm(`${rows.length} rows · ${orders.length} orders (${thisYear.length} from ${year}).\n\nImport the ${year} orders? Each order's boxes are added up and the customer's shipping payment is counted once, checked against Shopify. Re-importing the same file updates them.`)) return;
      await runImport(el, thisYear, reload);
    };
    i.click();
  };
  mount(el, h("section", { class: "card" },
    h("div", { class: "row", style: { justifyContent: "space-between" } },
      h("div", {}, h("h2", {}, "Shipping history from Redo"),
        imported?.orders
          ? h("p", { class: "muted small", style: { margin: 0 } }, `${imported.orders} orders imported (${shortDate(imported.first)} – ${shortDate(imported.last)}) · labels ${money(imported.cost, "USD")} · collected ${money(imported.paid, "USD")} · margin `,
            h("b", { class: imported.paid - imported.cost >= 0 ? "pos" : "neg" }, marginText(imported.paid - imported.cost)),
            h("span", {}, ` (Redo reported ${marginText(imported.reported)})`))
          : h("p", { class: "muted small", style: { margin: 0 } }, "Import past labels so analytics cover the whole year. Split orders are counted correctly: every box's label cost, the customer's shipping once.")),
      h("div", { class: "row" },
        h("a", { class: "btn", href: "/api/shipping/labels/export.csv", download: "" }, icon("download"), "Download all labels (CSV)"),
        go))));
}

async function runImport(el, orders, reload) {
  const bar = h("div", { class: "progress" }, h("i", { style: { width: "0%" } }));
  const status = h("div", { class: "small" });
  mount(el, h("section", { class: "card", role: "status" }, h("div", { class: "row" }, spinner(), h("b", {}, "Importing Redo history…")), bar, status));
  const results = [];
  let skipped = 0;
  let failed = 0;
  const CHUNK = 40;
  for (let i = 0; i < orders.length; i += CHUNK) {
    status.textContent = `${Math.min(i + CHUNK, orders.length)} of ${orders.length} orders`;
    try {
      const r = await api("/shipping/import/redo", { method: "POST", body: { orders: orders.slice(i, i + CHUNK), fresh: i === 0 } });
      results.push(...r.results);
      skipped += r.skipped;
    } catch (e) {
      failed += Math.min(CHUNK, orders.length - i);
      toast(`Batch ${i / CHUNK + 1}: ${e.message}`, true);
    }
    bar.firstChild.style.width = `${Math.round(((i + CHUNK) / orders.length) * 100)}%`;
  }
  const sum = (f) => results.reduce((n, r) => n + f(r), 0);
  const counted = results.filter((r) => !r.voided);
  const cost = sum((r) => (r.voided ? 0 : r.cost));
  const paid = sum((r) => (r.voided ? 0 : r.paid));
  const reported = sum((r) => r.reportedMargin);
  const split = results.filter((r) => r.boxes > 1);
  const fromShopify = results.filter((r) => r.paidSource === "shopify").length;
  const noted = results.filter((r) => r.notes.length);
  const download = () => {
    const lines = [["order", "boxes", "label_cost", "customer_paid_shipping", "paid_source", "true_margin", "redo_margin", "difference", "notes"].join(",")];
    for (const r of results) lines.push([r.order, r.boxes, r.cost.toFixed(2), r.paid.toFixed(2), r.paidSource, r.margin.toFixed(2), r.reportedMargin.toFixed(2), (r.reportedMargin - r.margin).toFixed(2), `"${r.notes.join("; ").replace(/"/g, "'")}"`].join(","));
    const a = h("a", { href: URL.createObjectURL(new Blob([lines.join("\n")], { type: "text/csv" })), download: "redo-shipping-check.csv" });
    a.click();
  };
  mount(el, h("section", { class: "card fade-in" },
    h("h2", {}, `Imported ${counted.length} orders`),
    h("div", { class: "kpis", style: { margin: "12px 0" } },
      h("div", { class: "kpi" }, h("div", { class: "kpi-label" }, "Label spend"), h("div", { class: "kpi-value" }, money(cost, "USD")), h("div", { class: "kpi-sub" }, `${sum((r) => r.boxes)} boxes`)),
      h("div", { class: "kpi" }, h("div", { class: "kpi-label" }, "Shipping collected"), h("div", { class: "kpi-value" }, money(paid, "USD")), h("div", { class: "kpi-sub" }, `${fromShopify} of ${results.length} checked in Shopify`)),
      h("div", { class: "kpi" }, h("div", { class: "kpi-label" }, "True margin"), h("div", { class: "kpi-value " + (paid - cost >= 0 ? "pos" : "neg") }, marginText(paid - cost)), h("div", { class: "kpi-sub" }, "payment counted once per order")),
      h("div", { class: "kpi" }, h("div", { class: "kpi-label" }, "Redo reported"), h("div", { class: "kpi-value" }, marginText(reported)), h("div", { class: "kpi-sub" }, `overstated by ${money(reported - (paid - cost), "USD")}`))),
    split.length ? [h("h3", { class: "section" }, `${split.length} orders shipped in more than one box`),
      h("div", { class: "tbl-wrap", style: { maxHeight: "360px", overflowY: "auto" } }, h("table", { class: "tbl" },
        h("thead", {}, h("tr", {}, ["Order", "Boxes", "Labels", "Customer paid", "True margin", "Redo said"].map((x) => h("th", { class: x === "Order" ? null : "num" }, x)))),
        h("tbody", {}, split.sort((a, b) => (b.reportedMargin - b.margin) - (a.reportedMargin - a.margin)).map((r) => h("tr", { title: r.notes.join("\n") || null },
          h("td", {}, h("b", {}, r.order)), h("td", { class: "num" }, r.boxes), h("td", { class: "num" }, money(r.cost, "USD")), h("td", { class: "num" }, money(r.paid, "USD")),
          h("td", { class: "num margin " + (r.margin >= 0 ? "pos" : "neg") }, marginText(r.margin)), h("td", { class: "num muted" }, marginText(r.reportedMargin)))))))] : null,
    noted.length ? h("details", { style: { marginTop: "12px" } }, h("summary", { class: "small" }, `${noted.length} orders with notes (refunded shipping, cancelled or shared labels)`),
      h("ul", { class: "small" }, noted.slice(0, 200).map((r) => h("li", {}, h("b", {}, r.order), " — ", r.notes.join("; "))))) : null,
    h("p", { class: "small muted" }, `${skipped} orders had no label in Redo and were skipped.`, failed ? ` ${failed} couldn't be imported — run the import again to retry.` : "",
      results.length - fromShopify ? ` ${results.length - fromShopify} orders weren't found in Shopify (manual orders, or older than 60 days if the app lacks the read_all_orders scope) — Redo's payment was used, counted once.` : ""),
    h("div", { class: "row" }, h("button", { class: "btn", onclick: download }, icon("download"), "Download the check (CSV)"), h("button", { class: "btn ghost", onclick: reload }, "Done"))));
}

async function renderBatchList(root, importEl) {
  mount(root, h("div", { class: "card" }, skeletonRows(4)));
  let batches, imported;
  try {
    ({ batches, imported } = await api("/shipping/batches"));
  } catch (e) {
    return mount(root, h("div", { class: "notice bad" }, e.message));
  }
  importCard(importEl, imported, () => renderBatchList(root, importEl));
  if (!batches.length) return mount(root, h("div", { class: "card empty" }, h("h2", {}, "No labels yet"), h("p", {}, "Every label you buy — one at a time or in bulk — shows up here for reprinting or voiding.")));
  const { labels } = await api("/shipping/labels");
  const byId = new Map(labels.map((l) => [String(l.id), l]));
  mount(root, h("div", { class: "card tbl-wrap", style: { padding: "6px 12px" } }, h("table", { class: "tbl" },
    h("thead", {}, h("tr", {}, ["Batch", "When", "Orders", "Labels", "Spend", "By", ""].map((x) => h("th", {}, x)))),
    h("tbody", {}, batches.flatMap((b) => {
      const ids = String(b.ids).split(",");
      const detail = h("tr", { class: "batch-detail", hidden: true }, h("td", { colspan: 7 }, h("table", { class: "tbl inner" }, h("tbody", {}, ids.map((id) => {
        const l = byId.get(id);
        if (!l) return null;
        const voidBtn = h("button", { class: "btn sm ghost danger" }, "Void");
        voidBtn.onclick = busy(voidBtn, async () => {
          if (await voidLabelFlow(l)) renderBatchList(root, importEl);
        });
        return h("tr", {},
          h("td", {}, l.order_name || "—"),
          h("td", {}, l.ship_to?.name, h("div", { class: "small muted" }, [l.ship_to?.city, l.ship_to?.state].filter(Boolean).join(", "))),
          h("td", {}, l.service_name, l.status === "voided" ? h("span", { class: "badge bad", style: { marginLeft: "6px" } }, "Voided") : null),
          h("td", { class: "mono" }, l.tracking_numbers.map((n) => h("div", {}, h("a", { href: trackHref(n, l.carrier), target: "_blank", rel: "noopener" }, n)))),
          h("td", { class: "num" }, l.cost != null ? money(l.cost, l.currency) : ""),
          h("td", { style: { whiteSpace: "nowrap" } }, l.status !== "voided" ? h("button", { class: "btn sm", onclick: () => printLabels({ ids: [l.id] }).catch((e) => toast(e.message, true)) }, "Print") : null,
            l.forms ? Array.from({ length: l.forms }, (_, n) => h("a", { class: "btn sm ghost", href: `/api/shipping/labels/${l.id}/forms/${n}`, target: "_blank", rel: "noopener" }, l.forms > 1 ? `Customs ${n + 1}` : "Customs")) : null,
            l.invoice && l.status !== "voided" ? h("button", { class: "btn sm ghost", onclick: () => openCommercialInvoice({ shipmentId: l.id }).catch((e) => toast(e.message, true)) }, "Invoice") : null,
            l.status !== "voided" ? voidBtn : null));
      })))));
      const toggle = h("button", { class: "btn sm ghost" }, "Details");
      toggle.onclick = () => { detail.hidden = !detail.hidden; toggle.textContent = detail.hidden ? "Details" : "Hide"; };
      const reprint = h("button", { class: "btn sm" }, icon("printer"), "Reprint");
      reprint.onclick = () => (b.batch.startsWith("label-") ? printLabels({ ids }) : printLabels({ batch: b.batch })).catch((e) => toast(e.message, true));
      return [h("tr", {},
        h("td", { class: "mono" }, b.batch.startsWith("label-") ? "—" : b.batch),
        h("td", { title: new Date(b.created_at).toLocaleString() }, fullTime(b.created_at)),
        h("td", { style: { maxWidth: "260px" } }, b.orders || "—"),
        h("td", {}, b.labels, b.voided ? h("span", { class: "small muted" }, ` (${b.voided} voided)`) : null),
        h("td", { class: "num" }, money(b.cost || 0, "USD")),
        h("td", {}, b.agent_name || "—"),
        h("td", { style: { textAlign: "right", whiteSpace: "nowrap" } }, reprint, toggle)), detail];
    })))));
}
