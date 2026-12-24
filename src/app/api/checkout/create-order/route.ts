// Creates a pending order in Supabase, then a matching Razorpay order.
// This is the one place the amount charged gets decided -- everything
// (price, stock, whether the product is even still active) is re-read
// from the database here. Nothing from the request body is trusted for
// money; the cart cookie only ever supplied variant ids and quantities.

import { NextResponse } from "next/server";
import { readCartItems } from "@/lib/cart/storage";
import { supabaseAdmin } from "@/lib/supabase/admin";
import { razorpay } from "@/lib/razorpay/client";
import { authoritativeProductImage } from "@/lib/shopify/product-images";
import { getCustomer } from "@/lib/supabase/customer-auth";

interface ShippingAddress {
  line1: string;
  line2?: string;
  city: string;
  state: string;
  pincode: string;
  country: string;
}

interface CreateOrderBody {
  customerName: string;
  customerEmail?: string;
  customerPhone: string;
  shippingAddress: ShippingAddress;
}

interface ProductRef {
  id: string;
  handle: string;
  title: string;
  status: string;
  product_images: { url: string; position: number }[];
}

interface VariantRef {
  id: string;
  title: string;
  sku: string | null;
  price: string;
  inventory_quantity: number;
  products: ProductRef | null;
}

// Free domestic shipping, matching the published shipping policy
// (/shipping: "free standard shipping on all orders within India" --
// wording corrected Nov 6 2026; checkout has always charged 0 for every
// domestic order, not just dress orders).
// International shipping isn't wired into checkout yet -- out of scope for
// this pass, tracked in MIGRATION.md.
const SHIPPING_AMOUNT = 0;

export async function POST(request: Request) {
  let body: CreateOrderBody;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid request body." }, { status: 400 });
  }

  const { customerName, customerEmail, customerPhone, shippingAddress } = body ?? {};
  if (customerEmail != null && typeof customerEmail !== "string") {
    return NextResponse.json({ error: "Enter a valid email address." }, { status: 400 });
  }

  if (typeof customerName !== "string" || !customerName.trim() ||
      typeof customerPhone !== "string" || !customerPhone.trim()) {
    return NextResponse.json(
      { error: "Name and phone are required." },
      { status: 400 },
    );
  }
  if (
    !shippingAddress ||
    ![shippingAddress.line1, shippingAddress.city, shippingAddress.state].every(
      (part) => typeof part === "string" && part.trim(),
    ) ||
    typeof shippingAddress.pincode !== "string" ||
    !/^[1-9]\d{5}$/.test(shippingAddress.pincode.trim())
  ) {
    return NextResponse.json(
      { error: "Enter a complete delivery address and a valid six-digit Indian PIN code." },
      { status: 400 },
    );
  }

  const items = await readCartItems();
  if (items.length === 0) {
    return NextResponse.json({ error: "Your cart is empty." }, { status: 400 });
  }

  const { data: variantRows, error: variantError } = await supabaseAdmin
    .from("product_variants")
    .select(
      "id, title, sku, price, inventory_quantity, products ( id, handle, title, status, product_images ( url, position ) )",
    )
    .in(
      "id",
      items.map((i) => i.variantId),
    );

  if (variantError) {
    return NextResponse.json(
      { error: "Could not load your cart. Please try again." },
      { status: 500 },
    );
  }

  const byId = new Map(
    ((variantRows ?? []) as unknown as VariantRef[]).map((r) => [r.id, r]),
  );

  const orderItems: {
    product_id: string;
    variant_id: string;
    product_title: string;
    variant_title: string;
    sku: string | null;
    image_url: string | null;
    unit_price: number;
    quantity: number;
    line_total: number;
  }[] = [];

  for (const item of items) {
    const row = byId.get(item.variantId);
    if (!row || !row.products || row.products.status !== "active") {
      return NextResponse.json(
        {
          error:
            "One of the items in your cart is no longer available. Please refresh your cart and try again.",
        },
        { status: 409 },
      );
    }
    if (row.inventory_quantity < item.quantity) {
      return NextResponse.json(
        {
          error: `Only ${row.inventory_quantity} left of "${row.products.title} (${row.title})". Please update the quantity in your cart.`,
        },
        { status: 409 },
      );
    }

    // Snapshot the same authoritative image the product page and cart
    // show (product-images.ts) -- the raw product_images rows are stale
    // for override products and once leaked a wrong product's photo into
    // fulfilment data. Snapshot stays null if nothing resolves; a neutral
    // placeholder, never another garment's photograph.
    const imageUrl = authoritativeProductImage(
      row.products.handle,
      row.products.product_images,
    );

    orderItems.push({
      variant_id: row.id,
      product_id: row.products.id,
      product_title: row.products.title,
      variant_title: row.title,
      sku: row.sku,
      image_url: imageUrl,
      unit_price: Number(row.price),
      quantity: item.quantity,
      line_total: Number(row.price) * item.quantity,
    });
  }

  const subtotal = orderItems.reduce((sum, i) => sum + i.line_total, 0);
  const total = subtotal + SHIPPING_AMOUNT;
  const amountInPaise = Math.round(total * 100);
  const customer = await getCustomer();

  const { data: order, error: orderError } = await supabaseAdmin
    .from("orders")
    .insert({
      ...(customer ? { customer_user_id: customer.id } : {}),
      customer_name: customerName.trim(),
      customer_email: customerEmail?.trim() || null,
      customer_phone: customerPhone.trim(),
      shipping_address: shippingAddress,
      subtotal,
      shipping_amount: SHIPPING_AMOUNT,
      total,
      status: "pending",
      payment_status: "created",
    })
    .select("id, order_number")
    .single();

  if (orderError || !order) {
    return NextResponse.json(
      { error: "Could not create your order. Please try again." },
      { status: 500 },
    );
  }

  const { error: itemsError } = await supabaseAdmin
    .from("order_items")
    .insert(orderItems.map((i) => ({ ...i, order_id: order.id })));

  if (itemsError) {
    // Remove the half created order so abandoned rows do not pile up.
    await supabaseAdmin.from("orders").delete().eq("id", order.id);
    return NextResponse.json(
      { error: "Could not save your order. Please try again." },
      { status: 500 },
    );
  }

  let razorpayOrder;
  try {
    razorpayOrder = await razorpay.orders.create({
      amount: amountInPaise,
      currency: "INR",
      receipt: order.order_number,
      notes: { supabase_order_id: order.id },
    });
  } catch (err) {
    // Keep Razorpay's reason in the server logs. No keys or customer data.
    const e = err as { statusCode?: number; error?: { code?: string; description?: string }; message?: string };
    console.error("razorpay order create failed", {
      orderNumber: order.order_number,
      status: e?.statusCode,
      code: e?.error?.code,
      description: e?.error?.description ?? e?.message,
    });
    return NextResponse.json(
      { error: "Could not start payment. Please try again." },
      { status: 500 },
    );
  }

  const { error: updateError } = await supabaseAdmin
    .from("orders")
    .update({ razorpay_order_id: razorpayOrder.id })
    .eq("id", order.id);

  if (updateError) {
    console.error("could not save razorpay order id", { orderNumber: order.order_number, code: updateError.code });
    return NextResponse.json(
      { error: "Could not start payment. Please try again." },
      { status: 500 },
    );
  }

  return NextResponse.json({
    supabaseOrderId: order.id,
    orderNumber: order.order_number,
    razorpayOrderId: razorpayOrder.id,
    amount: amountInPaise,
    currency: "INR",
    keyId: process.env.NEXT_PUBLIC_RAZORPAY_KEY_ID,
    customerName: customerName.trim(),
    customerEmail: customerEmail?.trim() || undefined,
    customerPhone: customerPhone.trim(),
  });
}
