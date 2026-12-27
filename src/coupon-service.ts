import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { withImmediateTransaction } from "./db.js";
import { AppError } from "./errors.js";
import {
  percentageToBps,
  type CouponType,
  type CreateCouponInput,
  type ListRedemptionsFilter,
  type PreviewInput,
  type RedeemInput,
  type UpdateCouponInput,
} from "./schemas.js";

interface CouponRow {
  id: string;
  code: string;
  type: CouponType;
  value_int: number;
  starts_at: string | null;
  expires_at: string;
  max_total_uses: number;
  max_uses_per_user: number;
  used_count: number;
  active: number;
  created_at: string;
  updated_at: string;
}

interface OrderRow {
  order_id: string;
  user_id: string;
  order_total_cents: number;
  total_discount_cents: number;
  has_percentage_coupon: number;
  created_at: string;
  updated_at: string;
}

interface RedemptionRow {
  id: string;
  order_id: string;
  coupon_id: string;
  coupon_code: string;
  coupon_type: CouponType;
  coupon_value_int: number;
  user_id: string;
  discount_cents: number;
  redeemed_at: string;
}

export interface CouponDTO {
  id: string;
  code: string;
  type: CouponType;
  value: number;
  startsAt: string | null;
  expiresAt: string;
  maxTotalUses: number;
  maxUsesPerUser: number;
  usedCount: number;
  remainingUses: number;
  active: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface AppliedCouponDTO {
  code: string;
  type: CouponType;
  value: number;
  discountCents: number;
}

export interface DiscountSummaryDTO {
  orderId: string | null;
  userId: string;
  orderTotalCents: number;
  previousDiscountCents: number;
  discountCents: number;
  totalDiscountCents: number;
  finalTotalCents: number;
  appliedCoupons: AppliedCouponDTO[];
}

export interface RedemptionResultDTO extends DiscountSummaryDTO {
  orderId: string;
  redeemedAt: string;
}

export interface RedemptionRecordDTO {
  id: string;
  orderId: string;
  couponId: string;
  code: string;
  type: CouponType;
  value: number;
  userId: string;
  discountCents: number;
  redeemedAt: string;
}

interface EvaluatedCouponPlan {
  existingOrder: OrderRow | null;
  items: Array<{
    coupon: CouponRow;
    discountCents: number;
  }>;
  previousDiscountCents: number;
  discountCents: number;
  totalDiscountCents: number;
  finalTotalCents: number;
  hasPercentageInRequest: boolean;
}

function formatValue(type: CouponType, valueInt: number): number {
  return type === "percentage" ? valueInt / 100 : valueInt;
}

function toCouponDTO(row: CouponRow): CouponDTO {
  return {
    id: row.id,
    code: row.code,
    type: row.type,
    value: formatValue(row.type, row.value_int),
    startsAt: row.starts_at,
    expiresAt: row.expires_at,
    maxTotalUses: row.max_total_uses,
    maxUsesPerUser: row.max_uses_per_user,
    usedCount: row.used_count,
    remainingUses: Math.max(0, row.max_total_uses - row.used_count),
    active: row.active === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toRedemptionRecordDTO(row: RedemptionRow): RedemptionRecordDTO {
  return {
    id: row.id,
    orderId: row.order_id,
    couponId: row.coupon_id,
    code: row.coupon_code,
    type: row.coupon_type,
    value: formatValue(row.coupon_type, row.coupon_value_int),
    userId: row.user_id,
    discountCents: row.discount_cents,
    redeemedAt: row.redeemed_at,
  };
}

function isUniqueViolation(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }
  const maybe = error as { errcode?: unknown; message?: unknown };
  if (maybe.errcode === 2067 || maybe.errcode === 1555) {
    return true;
  }
  return typeof maybe.message === "string" && maybe.message.includes("UNIQUE constraint failed");
}

function calculateCouponDiscount(coupon: CouponRow, remainingCents: number): number {
  if (remainingCents <= 0) {
    return 0;
  }
  const rawDiscount =
    coupon.type === "percentage"
      ? Math.floor((remainingCents * coupon.value_int) / 10_000)
      : coupon.value_int;
  // Never allow a discount to push the order total below zero.
  return Math.max(0, Math.min(rawDiscount, remainingCents));
}

export class CouponService {
  private readonly db: DatabaseSync;
  private readonly clock: () => Date;

  constructor(db: DatabaseSync, clock: () => Date = () => new Date()) {
    this.db = db;
    this.clock = clock;
  }

  private nowIso(): string {
    return this.clock().toISOString();
  }

  private findCouponByCode(code: string): CouponRow | undefined {
    const stmt = this.db.prepare("SELECT * FROM coupons WHERE code = ?");
    return stmt.get(code) as unknown as CouponRow | undefined;
  }

  createCoupon(input: CreateCouponInput): CouponDTO {
    const nowIso = this.nowIso();
    if (input.expiresAt <= nowIso) {
      throw new AppError(
        400,
        "EXPIRES_AT_IN_PAST",
        "A data de validade (expiresAt) deve ser futura",
      );
    }

    const valueInt =
      input.type === "percentage" ? percentageToBps(input.value) : input.value;
    if (valueInt === null) {
      throw new AppError(400, "INVALID_COUPON_VALUE", "Valor do cupom inválido");
    }

    const id = randomUUID();
    const startsAt = input.startsAt ?? null;
    const activeInt = (input.active ?? true) ? 1 : 0;

    try {
      const insertStmt = this.db.prepare(`
        INSERT INTO coupons (
          id, code, type, value_int, starts_at, expires_at,
          max_total_uses, max_uses_per_user, used_count, active,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)
      `);
      insertStmt.run(
        id,
        input.code,
        input.type,
        valueInt,
        startsAt,
        input.expiresAt,
        input.maxTotalUses,
        input.maxUsesPerUser,
        activeInt,
        nowIso,
        nowIso,
      );
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new AppError(
          409,
          "COUPON_ALREADY_EXISTS",
          `Já existe um cupom com o código ${input.code}`,
        );
      }
      throw error;
    }

    const created = this.findCouponByCode(input.code);
    if (!created) {
      throw new Error("Falha ao ler cupom recém-criado");
    }
    return toCouponDTO(created);
  }

  listCoupons(active?: boolean): CouponDTO[] {
    if (active === undefined) {
      const rows = this.db
        .prepare("SELECT * FROM coupons ORDER BY created_at DESC, code ASC")
        .all() as unknown as CouponRow[];
      return rows.map(toCouponDTO);
    }
    const rows = this.db
      .prepare("SELECT * FROM coupons WHERE active = ? ORDER BY created_at DESC, code ASC")
      .all(active ? 1 : 0) as unknown as CouponRow[];
    return rows.map(toCouponDTO);
  }

  getCoupon(code: string): CouponDTO {
    const row = this.findCouponByCode(code);
    if (!row) {
      throw new AppError(404, "COUPON_NOT_FOUND", `Cupom ${code} não encontrado`);
    }
    return toCouponDTO(row);
  }

  updateCoupon(code: string, input: UpdateCouponInput): CouponDTO {
    return withImmediateTransaction(this.db, () => {
      const existing = this.findCouponByCode(code);
      if (!existing) {
        throw new AppError(404, "COUPON_NOT_FOUND", `Cupom ${code} não encontrado`);
      }

      const nextStartsAt = input.startsAt !== undefined ? input.startsAt : existing.starts_at;
      const nextExpiresAt = input.expiresAt ?? existing.expires_at;
      const nextMaxTotalUses = input.maxTotalUses ?? existing.max_total_uses;
      const nextMaxUsesPerUser = input.maxUsesPerUser ?? existing.max_uses_per_user;
      const nextActive = input.active !== undefined ? (input.active ? 1 : 0) : existing.active;

      if (nextStartsAt !== null && nextExpiresAt <= nextStartsAt) {
        throw new AppError(
          400,
          "INVALID_VALIDITY_WINDOW",
          "expiresAt deve ser posterior a startsAt",
        );
      }

      if (nextMaxTotalUses < existing.used_count) {
        throw new AppError(
          409,
          "MAX_TOTAL_USES_BELOW_USED",
          `maxTotalUses (${nextMaxTotalUses}) não pode ser menor que os usos já realizados (${existing.used_count})`,
        );
      }

      if (nextMaxUsesPerUser > nextMaxTotalUses) {
        throw new AppError(
          400,
          "INVALID_USAGE_LIMITS",
          "maxUsesPerUser não pode ser maior que maxTotalUses",
        );
      }

      const nowIso = this.nowIso();
      this.db
        .prepare(`
          UPDATE coupons
          SET starts_at = ?, expires_at = ?, max_total_uses = ?,
              max_uses_per_user = ?, active = ?, updated_at = ?
          WHERE id = ?
        `)
        .run(
          nextStartsAt,
          nextExpiresAt,
          nextMaxTotalUses,
          nextMaxUsesPerUser,
          nextActive,
          nowIso,
          existing.id,
        );

      const updated = this.findCouponByCode(code);
      if (!updated) {
        throw new Error("Falha ao ler cupom atualizado");
      }
      return toCouponDTO(updated);
    });
  }

  deleteCoupon(code: string): void {
    withImmediateTransaction(this.db, () => {
      const existing = this.findCouponByCode(code);
      if (!existing) {
        throw new AppError(404, "COUPON_NOT_FOUND", `Cupom ${code} não encontrado`);
      }

      const usage = this.db
        .prepare("SELECT COUNT(*) AS total FROM redemptions WHERE coupon_id = ?")
        .get(existing.id) as unknown as { total: number };

      if (existing.used_count > 0 || usage.total > 0) {
        throw new AppError(
          409,
          "COUPON_HAS_REDEMPTIONS",
          `Cupom ${code} já possui resgates e não pode ser removido; desative-o com PATCH`,
        );
      }

      this.db.prepare("DELETE FROM coupons WHERE id = ?").run(existing.id);
    });
  }

  private evaluatePlan(
    orderId: string | undefined,
    userId: string,
    orderTotalCents: number,
    codes: string[],
    nowIso: string,
  ): EvaluatedCouponPlan {
    let existingOrder: OrderRow | null = null;
    if (orderId !== undefined) {
      const row = this.db
        .prepare("SELECT * FROM orders WHERE order_id = ?")
        .get(orderId) as unknown as OrderRow | undefined;
      existingOrder = row ?? null;

      if (existingOrder) {
        if (existingOrder.user_id !== userId) {
          throw new AppError(
            409,
            "ORDER_USER_MISMATCH",
            `O pedido ${orderId} já pertence a outro usuário`,
          );
        }
        if (existingOrder.order_total_cents !== orderTotalCents) {
          throw new AppError(
            409,
            "ORDER_TOTAL_MISMATCH",
            `O valor total do pedido ${orderId} diverge do já registrado (${existingOrder.order_total_cents} centavos)`,
          );
        }
      }
    }

    const coupons: CouponRow[] = [];
    for (const code of codes) {
      const coupon = this.findCouponByCode(code);
      if (!coupon) {
        throw new AppError(404, "COUPON_NOT_FOUND", `Cupom ${code} não encontrado`);
      }
      coupons.push(coupon);
    }

    // Deterministic application order: percentage first, then fixed sorted by code.
    coupons.sort((a, b) => {
      if (a.type !== b.type) {
        return a.type === "percentage" ? -1 : 1;
      }
      return a.code.localeCompare(b.code);
    });

    const userUsageStmt = this.db.prepare(
      "SELECT COUNT(*) AS total FROM redemptions WHERE coupon_id = ? AND user_id = ?",
    );
    const orderCouponStmt = this.db.prepare(
      "SELECT 1 AS found FROM redemptions WHERE order_id = ? AND coupon_id = ? LIMIT 1",
    );

    let percentageCount = 0;
    for (const coupon of coupons) {
      if (coupon.active !== 1) {
        throw new AppError(409, "COUPON_INACTIVE", `Cupom ${coupon.code} está inativo`);
      }

      if (coupon.starts_at !== null && nowIso < coupon.starts_at) {
        throw new AppError(
          409,
          "COUPON_NOT_YET_VALID",
          `Cupom ${coupon.code} ainda não está válido`,
        );
      }

      if (nowIso >= coupon.expires_at) {
        throw new AppError(409, "COUPON_EXPIRED", `Cupom ${coupon.code} expirou`);
      }

      if (existingOrder) {
        const alreadyApplied = orderCouponStmt.get(existingOrder.order_id, coupon.id) as
          | { found: number }
          | undefined;
        if (alreadyApplied) {
          throw new AppError(
            409,
            "COUPON_ALREADY_APPLIED_TO_ORDER",
            `Cupom ${coupon.code} já foi aplicado ao pedido ${existingOrder.order_id}`,
          );
        }
      }

      if (coupon.used_count >= coupon.max_total_uses) {
        throw new AppError(
          409,
          "COUPON_USAGE_LIMIT_REACHED",
          `Cupom ${coupon.code} atingiu o limite total de usos`,
        );
      }

      const userUsage = userUsageStmt.get(coupon.id, userId) as unknown as { total: number };
      if (userUsage.total >= coupon.max_uses_per_user) {
        throw new AppError(
          409,
          "USER_USAGE_LIMIT_REACHED",
          `Usuário atingiu o limite de usos do cupom ${coupon.code}`,
        );
      }

      if (coupon.type === "percentage") {
        percentageCount += 1;
      }
    }

    if (
      percentageCount > 1 ||
      (percentageCount === 1 && existingOrder?.has_percentage_coupon === 1)
    ) {
      throw new AppError(
        409,
        "PERCENTAGE_COUPON_NOT_COMBINABLE",
        "Não é permitido combinar mais de um cupom do tipo percentual no mesmo pedido",
      );
    }

    const previousDiscountCents = existingOrder?.total_discount_cents ?? 0;
    let remainingCents = Math.max(0, orderTotalCents - previousDiscountCents);
    let discountCents = 0;

    const items = coupons.map((coupon) => {
      const itemDiscount = calculateCouponDiscount(coupon, remainingCents);
      remainingCents -= itemDiscount;
      discountCents += itemDiscount;
      return { coupon, discountCents: itemDiscount };
    });

    const totalDiscountCents = previousDiscountCents + discountCents;
    const finalTotalCents = orderTotalCents - totalDiscountCents;

    return {
      existingOrder,
      items,
      previousDiscountCents,
      discountCents,
      totalDiscountCents,
      finalTotalCents,
      hasPercentageInRequest: percentageCount > 0,
    };
  }

  previewRedemption(input: PreviewInput): DiscountSummaryDTO {
    const nowIso = this.nowIso();
    const plan = this.evaluatePlan(
      input.orderId,
      input.userId,
      input.orderTotalCents,
      input.codes,
      nowIso,
    );

    return {
      orderId: input.orderId ?? null,
      userId: input.userId,
      orderTotalCents: input.orderTotalCents,
      previousDiscountCents: plan.previousDiscountCents,
      discountCents: plan.discountCents,
      totalDiscountCents: plan.totalDiscountCents,
      finalTotalCents: plan.finalTotalCents,
      appliedCoupons: plan.items.map(({ coupon, discountCents }) => ({
        code: coupon.code,
        type: coupon.type,
        value: formatValue(coupon.type, coupon.value_int),
        discountCents,
      })),
    };
  }

  redeemCoupons(input: RedeemInput): RedemptionResultDTO {
    return withImmediateTransaction(this.db, () => {
      const nowIso = this.nowIso();
      const plan = this.evaluatePlan(
        input.orderId,
        input.userId,
        input.orderTotalCents,
        input.codes,
        nowIso,
      );

      const nextHasPercentage =
        plan.existingOrder?.has_percentage_coupon === 1 || plan.hasPercentageInRequest ? 1 : 0;

      if (!plan.existingOrder) {
        this.db
          .prepare(`
            INSERT INTO orders (
              order_id, user_id, order_total_cents, total_discount_cents,
              has_percentage_coupon, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?)
          `)
          .run(
            input.orderId,
            input.userId,
            input.orderTotalCents,
            plan.totalDiscountCents,
            nextHasPercentage,
            nowIso,
            nowIso,
          );
      } else {
        this.db
          .prepare(`
            UPDATE orders
            SET total_discount_cents = ?, has_percentage_coupon = ?, updated_at = ?
            WHERE order_id = ?
          `)
          .run(plan.totalDiscountCents, nextHasPercentage, nowIso, input.orderId);
      }

      const incrementCouponStmt = this.db.prepare(`
        UPDATE coupons
        SET used_count = used_count + 1, updated_at = ?
        WHERE id = ? AND active = 1 AND used_count < max_total_uses
      `);

      const insertRedemptionStmt = this.db.prepare(`
        INSERT INTO redemptions (
          id, order_id, coupon_id, coupon_code, coupon_type,
          coupon_value_int, user_id, discount_cents, redeemed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      for (const { coupon, discountCents } of plan.items) {
        const updateResult = incrementCouponStmt.run(nowIso, coupon.id);
        if (Number(updateResult.changes) !== 1) {
          throw new AppError(
            409,
            "COUPON_USAGE_LIMIT_REACHED",
            `Cupom ${coupon.code} atingiu o limite total de usos`,
          );
        }

        insertRedemptionStmt.run(
          randomUUID(),
          input.orderId,
          coupon.id,
          coupon.code,
          coupon.type,
          coupon.value_int,
          input.userId,
          discountCents,
          nowIso,
        );
      }

      return {
        orderId: input.orderId,
        userId: input.userId,
        orderTotalCents: input.orderTotalCents,
        previousDiscountCents: plan.previousDiscountCents,
        discountCents: plan.discountCents,
        totalDiscountCents: plan.totalDiscountCents,
        finalTotalCents: plan.finalTotalCents,
        appliedCoupons: plan.items.map(({ coupon, discountCents }) => ({
          code: coupon.code,
          type: coupon.type,
          value: formatValue(coupon.type, coupon.value_int),
          discountCents,
        })),
        redeemedAt: nowIso,
      };
    });
  }

  listRedemptions(filter: ListRedemptionsFilter): RedemptionRecordDTO[] {
    const conditions: string[] = [];
    const params: string[] = [];

    if (filter.orderId !== undefined) {
      conditions.push("order_id = ?");
      params.push(filter.orderId);
    }
    if (filter.userId !== undefined) {
      conditions.push("user_id = ?");
      params.push(filter.userId);
    }
    if (filter.code !== undefined) {
      conditions.push("coupon_code = ?");
      params.push(filter.code);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const sql = `SELECT * FROM redemptions ${whereClause} ORDER BY redeemed_at DESC, id ASC`;
    const rows = this.db.prepare(sql).all(...params) as unknown as RedemptionRow[];
    return rows.map(toRedemptionRecordDTO);
  }
}
