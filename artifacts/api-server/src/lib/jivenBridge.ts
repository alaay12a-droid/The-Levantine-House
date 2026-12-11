// إرسال الطلبات المكتملة والمحصّلة نقدًا إلى كاشير البيت الشامي في جِفن، مع إعادة المحاولة.
// معطّل تلقائيًا ما لم يُضبط JIVEN_BASE_URL و JIVEN_API_KEY. أي فشل هنا لا يؤثر على الطلب في التطبيق.
import { db, ordersTable, jivenSyncTable } from "@workspace/db";
import { eq, and, lte, or, isNull, sql } from "drizzle-orm";
import { logger } from "./logger.js";
import { buildSalePayload, decide, reconcile, type LevantineOrder } from "./jivenPayload.js";

const BASE = (process.env.JIVEN_BASE_URL ?? "").replace(/\/+$/, "");
const KEY = process.env.JIVEN_API_KEY ?? "";
const enabled = () => !!BASE && !!KEY;
const MAX_ATTEMPTS = 30;
const backoffMs = (n: number) => Math.min(60 * 60_000, 30_000 * 2 ** Math.min(n, 8));

async function call(path: string, body: unknown): Promise<{ status: number; json: any }> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 15_000);
  try {
    const res = await fetch(`${BASE}${path}`, { method: "POST", headers: { "content-type": "application/json", "x-api-key": KEY }, body: JSON.stringify(body), signal: ctrl.signal });
    let json: any = null; try { json = await res.json(); } catch { /* */ }
    return { status: res.status, json };
  } finally { clearTimeout(t); }
}

/** نستدعيها بعد أي تغيير حالة إلى done أو cancelled. لا ترمي أخطاء. */
export function queueJivenSync(orderId: number): void {
  if (!enabled()) return;
  syncOrder(orderId).catch((err) => logger.warn({ err, orderId }, "jiven sync failed to queue"));
}

async function syncOrder(orderId: number): Promise<void> {
  const [o] = await db.select().from(ordersTable).where(eq(ordersTable.id, orderId));
  if (!o) return;
  const [row] = await db.select().from(jivenSyncTable).where(eq(jivenSyncTable.orderId, orderId));
  const action = decide(o as unknown as LevantineOrder, row ? { saleState: row.saleState, voidState: row.voidState } : null);
  if (action === "skip") { await db.insert(jivenSyncTable).values({ orderId, saleState: "skipped" }).onConflictDoNothing(); return; }
  if (action === "send_sale") { await db.insert(jivenSyncTable).values({ orderId, saleState: "pending" }).onConflictDoNothing(); }
  if (action === "send_void") { await db.update(jivenSyncTable).set({ voidState: "pending", attempts: 0, nextAttemptAt: null, updatedAt: new Date() }).where(eq(jivenSyncTable.orderId, orderId)); }
  if (action === "send_sale" || action === "send_void") await attempt(orderId);
}

async function attempt(orderId: number): Promise<void> {
  const [row] = await db.select().from(jivenSyncTable).where(eq(jivenSyncTable.orderId, orderId));
  if (!row) return;
  const [o] = await db.select().from(ordersTable).where(eq(ordersTable.id, orderId));
  if (!o) return;
  const voiding = row.voidState === "pending";
  try {
    let r;
    if (voiding) r = await call(`/app-api/v1/sales-import/orders/${orderId}/void`, { reason: "أُلغي في تطبيق البيت الشامي" });
    else if (row.saleState === "pending") {
      const p = buildSalePayload(o as unknown as LevantineOrder);
      if (!p) { await db.update(jivenSyncTable).set({ saleState: "skipped", updatedAt: new Date() }).where(eq(jivenSyncTable.orderId, orderId)); return; }
      // لا نرسل إلا إذا طابق المبلغ المدفوع الأسطر بالهللة؛ غير ذلك نوقفه ونسجّل السبب بدل تسجيل مبلغ خاطئ
      const bad = reconcile(o as unknown as LevantineOrder);
      if (bad) { await db.update(jivenSyncTable).set({ saleState: "failed", lastError: bad.slice(0, 300), attempts: row.attempts + 1, updatedAt: new Date() }).where(eq(jivenSyncTable.orderId, orderId)); logger.error({ orderId, bad }, "jiven amount mismatch; not sent"); return; }
      r = await call("/app-api/v1/sales-import/orders", p);
    } else return;
    const ok = r.status === 200 || r.status === 201;
    // 4xx (غير 429/401/403) = رفض دائم؛ نسجّله ولا نعيد المحاولة. غير ذلك يُعاد لاحقًا.
    const permanent = !ok && r.status >= 400 && r.status < 500 && ![401, 403, 429].includes(r.status);
    const set: Record<string, unknown> = { updatedAt: new Date(), attempts: row.attempts + 1 };
    if (ok) { if (voiding) set.voidState = "sent"; else { set.saleState = "sent"; set.jivenNumber = r.json?.order?.number ?? null; } set.lastError = null; set.nextAttemptAt = null; }
    else if (permanent) { if (voiding) set.voidState = "failed"; else set.saleState = "failed"; set.lastError = `${r.status} ${r.json?.error?.code ?? ""} ${r.json?.error?.message ?? ""}`.slice(0, 300); set.nextAttemptAt = null; logger.error({ orderId, status: r.status, body: r.json }, "jiven rejected order"); }
    else { set.lastError = `${r.status}`; set.nextAttemptAt = new Date(Date.now() + backoffMs(row.attempts)); }
    await db.update(jivenSyncTable).set(set).where(eq(jivenSyncTable.orderId, orderId));
  } catch (err) {
    await db.update(jivenSyncTable).set({ attempts: row.attempts + 1, lastError: String((err as Error)?.message ?? err).slice(0, 300), nextAttemptAt: new Date(Date.now() + backoffMs(row.attempts)), updatedAt: new Date() }).where(eq(jivenSyncTable.orderId, orderId));
  }
}

/** يعيد محاولة المعلّق (يُستدعى كل دقيقة). يحفظ الإرسال عبر إعادة تشغيل السيرفر لأن الحالة في قاعدة البيانات. */
export function startJivenRetryLoop(): void {
  if (!enabled()) return;
  const tick = async () => {
    try {
      const due = await db.select({ orderId: jivenSyncTable.orderId }).from(jivenSyncTable).where(and(
        or(eq(jivenSyncTable.saleState, "pending"), eq(jivenSyncTable.voidState, "pending")),
        lte(jivenSyncTable.attempts, MAX_ATTEMPTS),
        or(isNull(jivenSyncTable.nextAttemptAt), lte(jivenSyncTable.nextAttemptAt, sql`now()`)),
      )).limit(20);
      for (const d of due) await attempt(d.orderId);
    } catch (err) { logger.warn({ err }, "jiven retry tick failed"); }
  };
  setInterval(tick, 60_000).unref();
  void tick();
}
