import { createInterface } from "node:readline";
import { CouponService } from "../src/coupon-service.js";
import { openDatabase } from "../src/db.js";
import { AppError } from "../src/errors.js";

const [dbPath, couponCode, orderId, userId, orderTotalCentsRaw, nowIso] = process.argv.slice(2);

if (!dbPath || !couponCode || !orderId || !userId || !orderTotalCentsRaw || !nowIso) {
  process.stderr.write("Missing worker arguments\n");
  process.exit(2);
}

const db = openDatabase(dbPath);
const service = new CouponService(db, () => new Date(nowIso));

const rl = createInterface({ input: process.stdin });

process.stdout.write("READY\n");

rl.once("line", () => {
  rl.close();
  try {
    const result = service.redeemCoupons({
      orderId,
      userId,
      orderTotalCents: Number(orderTotalCentsRaw),
      codes: [couponCode],
    });
    process.stdout.write(`${JSON.stringify({ ok: true, result })}\n`);
  } catch (error) {
    if (error instanceof AppError) {
      process.stdout.write(
        `${JSON.stringify({ ok: false, statusCode: error.statusCode, errorCode: error.code, message: error.message })}\n`,
      );
    } else {
      const message = error instanceof Error ? error.message : String(error);
      process.stdout.write(
        `${JSON.stringify({ ok: false, statusCode: 500, errorCode: "UNEXPECTED", message })}\n`,
      );
    }
  } finally {
    db.close();
  }
});
