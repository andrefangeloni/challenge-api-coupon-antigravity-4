import Fastify, { type FastifyInstance } from "fastify";
import { ZodError } from "zod";
import { CouponService } from "./coupon-service.js";
import { openDatabase } from "./db.js";
import { AppError } from "./errors.js";
import {
  couponParamsSchema,
  createCouponBodySchema,
  listCouponsQuerySchema,
  listRedemptionsQuerySchema,
  previewBodySchema,
  redeemBodySchema,
  updateCouponBodySchema,
} from "./schemas.js";

export interface BuildAppOptions {
  dbPath?: string;
  clock?: () => Date;
  logger?: boolean;
}

export function buildApp(options: BuildAppOptions = {}): FastifyInstance {
  const dbPath = options.dbPath ?? process.env.DB_PATH ?? "./data/coupons.sqlite";
  const db = openDatabase(dbPath);
  const service = new CouponService(db, options.clock);

  const app = Fastify({
    logger: options.logger ?? false,
  });

  app.addHook("onClose", async () => {
    db.close();
  });

  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof AppError) {
      const payload: { error: string; message: string; details?: unknown } = {
        error: error.code,
        message: error.message,
      };
      if (error.details !== undefined) {
        payload.details = error.details;
      }
      return reply.status(error.statusCode).send(payload);
    }

    if (error instanceof ZodError) {
      return reply.status(400).send({
        error: "VALIDATION_ERROR",
        message: "Dados da requisição inválidos",
        details: error.issues.map((issue) => ({
          path: issue.path.join("."),
          message: issue.message,
        })),
      });
    }

    const maybeFastifyError = error as { statusCode?: number; code?: string; message?: string };
    if (
      maybeFastifyError.statusCode !== undefined &&
      maybeFastifyError.statusCode >= 400 &&
      maybeFastifyError.statusCode < 500
    ) {
      return reply.status(maybeFastifyError.statusCode).send({
        error: maybeFastifyError.code ?? "BAD_REQUEST",
        message: maybeFastifyError.message ?? "Requisição inválida",
      });
    }

    app.log.error(error);
    return reply.status(500).send({
      error: "INTERNAL_SERVER_ERROR",
      message: "Erro interno do servidor",
    });
  });

  app.get("/health", async () => ({ status: "ok" }));

  app.post("/coupons", async (request, reply) => {
    const body = createCouponBodySchema.parse(request.body);
    const coupon = service.createCoupon(body);
    return reply.status(201).send(coupon);
  });

  app.get("/coupons", async (request) => {
    const query = listCouponsQuerySchema.parse(request.query);
    return { coupons: service.listCoupons(query.active) };
  });

  app.get("/coupons/:code", async (request) => {
    const params = couponParamsSchema.parse(request.params);
    return service.getCoupon(params.code);
  });

  app.patch("/coupons/:code", async (request) => {
    const params = couponParamsSchema.parse(request.params);
    const body = updateCouponBodySchema.parse(request.body);
    return service.updateCoupon(params.code, body);
  });

  app.delete("/coupons/:code", async (request, reply) => {
    const params = couponParamsSchema.parse(request.params);
    service.deleteCoupon(params.code);
    return reply.status(204).send();
  });

  app.post("/coupons/preview", async (request) => {
    const body = previewBodySchema.parse(request.body);
    return service.previewRedemption(body);
  });

  app.post("/redemptions", async (request, reply) => {
    const body = redeemBodySchema.parse(request.body);
    const result = service.redeemCoupons(body);
    return reply.status(201).send(result);
  });

  app.get("/redemptions", async (request) => {
    const query = listRedemptionsQuerySchema.parse(request.query);
    return { redemptions: service.listRedemptions(query) };
  });

  return app;
}
