import { z } from "zod";

export const MAX_MONEY_CENTS = 1_000_000_000;
const CODE_PATTERN = /^[A-Z0-9_-]{3,40}$/;

export function normalizeCouponCode(raw: string): string {
  return raw.trim().toUpperCase();
}

export function normalizeIsoTimestamp(raw: string): string {
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) {
    throw new Error(`Invalid ISO timestamp: ${raw}`);
  }
  return date.toISOString();
}

export function percentageToBps(value: number): number | null {
  if (!Number.isFinite(value) || value <= 0 || value > 100) {
    return null;
  }
  const scaled = value * 100;
  const rounded = Math.round(scaled);
  if (Math.abs(scaled - rounded) > 1e-8) {
    return null;
  }
  return rounded >= 1 && rounded <= 10_000 ? rounded : null;
}

const isoDatetimeSchema = z
  .iso.datetime({ offset: true, message: "Use uma data ISO-8601 com fuso horário (ex: 2027-01-01T00:00:00Z)" })
  .transform(normalizeIsoTimestamp);

export const couponCodeSchema = z
  .string()
  .transform(normalizeCouponCode)
  .refine(
    (code) => CODE_PATTERN.test(code),
    "Código deve ter entre 3 e 40 caracteres (A-Z, 0-9, '_' ou '-')",
  );

const identifierSchema = z
  .string()
  .trim()
  .min(1, "Campo obrigatório")
  .max(120, "Máximo de 120 caracteres");

const couponTypeSchema = z.enum(["percentage", "fixed"]);

export const createCouponBodySchema = z
  .object({
    code: couponCodeSchema,
    type: couponTypeSchema,
    value: z.number().finite(),
    startsAt: isoDatetimeSchema.nullable().optional(),
    expiresAt: isoDatetimeSchema,
    maxTotalUses: z.number().int().min(1).max(1_000_000_000),
    maxUsesPerUser: z.number().int().min(1).max(1_000_000_000),
    active: z.boolean().optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (data.type === "percentage") {
      if (percentageToBps(data.value) === null) {
        ctx.addIssue({
          code: "custom",
          path: ["value"],
          message: "Para cupom percentual, value deve estar entre 0.01 e 100 com no máximo 2 casas decimais",
        });
      }
    } else if (!Number.isInteger(data.value) || data.value < 1 || data.value > MAX_MONEY_CENTS) {
      ctx.addIssue({
        code: "custom",
        path: ["value"],
        message: `Para cupom de valor fixo, value deve ser um inteiro em centavos entre 1 e ${MAX_MONEY_CENTS}`,
      });
    }

    if (data.maxUsesPerUser > data.maxTotalUses) {
      ctx.addIssue({
        code: "custom",
        path: ["maxUsesPerUser"],
        message: "maxUsesPerUser não pode ser maior que maxTotalUses",
      });
    }

    if (data.startsAt && data.expiresAt <= data.startsAt) {
      ctx.addIssue({
        code: "custom",
        path: ["expiresAt"],
        message: "expiresAt deve ser posterior a startsAt",
      });
    }
  });

export const updateCouponBodySchema = z
  .object({
    startsAt: isoDatetimeSchema.nullable().optional(),
    expiresAt: isoDatetimeSchema.optional(),
    maxTotalUses: z.number().int().min(1).max(1_000_000_000).optional(),
    maxUsesPerUser: z.number().int().min(1).max(1_000_000_000).optional(),
    active: z.boolean().optional(),
  })
  .strict()
  .refine(
    (data) =>
      data.startsAt !== undefined ||
      data.expiresAt !== undefined ||
      data.maxTotalUses !== undefined ||
      data.maxUsesPerUser !== undefined ||
      data.active !== undefined,
    "Informe ao menos um campo para atualização",
  );

export const listCouponsQuerySchema = z
  .object({
    active: z
      .enum(["true", "false"])
      .transform((v) => v === "true")
      .optional(),
  })
  .strict();

export const couponParamsSchema = z.object({
  code: couponCodeSchema,
});

const codesArraySchema = z
  .array(couponCodeSchema)
  .min(1, "Informe ao menos um cupom")
  .max(20, "Máximo de 20 cupons por requisição")
  .superRefine((codes, ctx) => {
    const seen = new Set<string>();
    for (let i = 0; i < codes.length; i += 1) {
      const code = codes[i];
      if (code === undefined) {
        continue;
      }
      if (seen.has(code)) {
        ctx.addIssue({
          code: "custom",
          path: [i],
          message: `Cupom duplicado na requisição: ${code}`,
        });
      }
      seen.add(code);
    }
  });

export const redeemBodySchema = z
  .object({
    orderId: identifierSchema,
    userId: identifierSchema,
    orderTotalCents: z.number().int().min(0).max(MAX_MONEY_CENTS),
    codes: codesArraySchema,
  })
  .strict();

export const previewBodySchema = z
  .object({
    orderId: identifierSchema.optional(),
    userId: identifierSchema,
    orderTotalCents: z.number().int().min(0).max(MAX_MONEY_CENTS),
    codes: codesArraySchema,
  })
  .strict();

export const listRedemptionsQuerySchema = z
  .object({
    orderId: identifierSchema.optional(),
    userId: identifierSchema.optional(),
    code: couponCodeSchema.optional(),
  })
  .strict();

export type CouponType = z.infer<typeof couponTypeSchema>;
export type CreateCouponInput = z.infer<typeof createCouponBodySchema>;
export type UpdateCouponInput = z.infer<typeof updateCouponBodySchema>;
export type RedeemInput = z.infer<typeof redeemBodySchema>;
export type PreviewInput = z.infer<typeof previewBodySchema>;
export type ListRedemptionsFilter = z.infer<typeof listRedemptionsQuerySchema>;
