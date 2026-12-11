// منطق نقي (بلا قاعدة بيانات ولا شبكة) لتحويل طلب البيت الشامي إلى طلب جِفن، وقرار الإرسال.
// مبالغ البيت الشامي مخزّنة بالهللات (totalPrice/deliveryFee/discountAmount) وأسعار الأصناف في items بالريال.

export interface LevantineOrder {
  id: number;
  status: string;
  orderType: string;
  paymentMethod: string;
  items: unknown;
  totalPrice: number;          // هللات: الإجمالي المدفوع = أصناف + توصيل − خصم (كما يرسله تطبيق العميل)
  deliveryFee: number;         // هللات
  discountAmount: number | null; // هللات
}

export interface JivenSalePayload {
  externalId: string;
  orderType: "delivery" | "pickup";
  paymentMethod: "cash";
  items: { name: string; price: number; quantity: number }[];
  deliveryFee: number;
  discountAmount: number;
}

const sar = (halalas: number) => Math.round(halalas) / 100;

/** يرجع null إذا كان الطلب غير مؤهل للإرسال (غير نقدي أو غير مكتمل). */
export function buildSalePayload(o: LevantineOrder): JivenSalePayload | null {
  if (o.status !== "done") return null;
  if (o.paymentMethod !== "cash") return null;       // المحفظة وميسّر لا تُرسل حاليًا
  if (!Array.isArray(o.items) || o.items.length === 0) return null;
  const items = (o.items as any[]).map((i) => ({ name: String(i.name), price: Number(i.price), quantity: Number(i.quantity) }));
  return {
    externalId: String(o.id),
    orderType: o.orderType === "pickup" ? "pickup" : "delivery",
    paymentMethod: "cash",
    items,
    deliveryFee: sar(o.deliveryFee),
    discountAmount: sar(o.discountAmount ?? 0),
  };
}

/** مطابقة المبلغ المحصَّل مع الأسطر بالهللة: أصناف + توصيل − خصم يجب أن = totalPrice. يرجع نصًا بالخطأ أو null. */
export function reconcile(o: LevantineOrder): string | null {
  if (!Array.isArray(o.items)) return "no items";
  let items = 0;
  for (const i of o.items as any[]) {
    const line = Math.round(Number(i.price) * 100) * Number(i.quantity);
    if (!Number.isFinite(line)) return "bad item";
    items += line;
  }
  const expected = items + Math.round(o.deliveryFee ?? 0) - Math.round(o.discountAmount ?? 0);
  return expected === Math.round(o.totalPrice) ? null : `amount mismatch: lines ${expected} vs paid ${Math.round(o.totalPrice)} (halalas)`;
}

export type Action = "send_sale" | "send_void" | "skip" | "none";
export interface SyncRow { saleState: string; voidState: string | null }

/** ماذا نفعل عند تغيّر حالة الطلب؟ (row = سجل المزامنة السابق إن وجد) */
export function decide(o: LevantineOrder, row: SyncRow | null): Action {
  if (o.status === "done") {
    if (row) return "none";                            // أُرسل/قيد الإرسال سابقًا: لا تكرار
    return buildSalePayload(o) ? "send_sale" : "skip";
  }
  if (o.status === "cancelled") {
    if (!row || row.saleState === "skipped") return "none";   // لم يصل جِفن أصلًا
    if (row.voidState) return "none";
    return "send_void";
  }
  return "none";
}
